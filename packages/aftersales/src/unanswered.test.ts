import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createExecutor,
  createScriptedModel,
  getTask,
  listWriteIntents,
  postCustomerMessage,
  type ScriptedStep,
  type WriteOperationDeclaration,
  wakeDueTasks,
} from "@reckon/kernel";
import { afterEach, beforeEach, expect, onTestFinished, test } from "vitest";
import { createAftersalesPackage } from "./index.ts";
import {
  type AftersalesUnderTest,
  lastToolResult,
  startAftersalesUnderTest,
} from "./test-support.ts";

let env: AftersalesUnderTest;

beforeEach(async () => {
  env = await startAftersalesUnderTest({
    run: {
      retryPolicy: {
        maxAttempts: 2,
        initialBackoffMs: 10,
        backoffMultiplier: 1,
        requestTimeoutMs: 200,
      },
    },
  });
  await env.mock.reset();
});

afterEach(async () => {
  await env.close();
});

type Fault =
  | "drop"
  | "hang"
  | "html"
  | "drop_after_forwarding"
  | "502_after_forwarding"
  | { status: number; code: string }
  | number;

interface Gateway {
  url: string;
  received: string[];
  fault: (method: string, n: number) => Fault | undefined;
}

async function startGateway(fault: Gateway["fault"]): Promise<Gateway> {
  const received: string[] = [];
  const gateway: Gateway = { url: "", received, fault };

  async function forward(request: IncomingMessage) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(chunk);
    }
    const { "content-type": contentType, "idempotency-key": key } = request.headers;
    return fetch(new URL(request.url ?? "/", env.businessServiceUrl), {
      method: request.method ?? "GET",
      headers: {
        ...(contentType === undefined ? {} : { "content-type": contentType }),
        ...(typeof key === "string" ? { "idempotency-key": key } : {}),
      },
      ...(request.method === "POST" ? { body: Buffer.concat(chunks) } : {}),
    });
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const method = request.method ?? "GET";
    received.push(method);
    const n = received.filter((other) => other === method).length;
    const how = gateway.fault(method, n);
    if (how === "hang") {
      return;
    }
    if (how === "drop") {
      request.socket.destroy();
      return;
    }
    if (how === "html") {
      response.writeHead(200, { "content-type": "text/html" }).end("<h1>Welcome</h1>");
      return;
    }
    if (typeof how === "object") {
      response
        .writeHead(how.status, { "content-type": "application/json" })
        .end(JSON.stringify({ error: { code: how.code, message: "refused" } }));
      return;
    }
    if (typeof how === "number") {
      response.writeHead(how, { "content-type": "text/html" }).end("<h1>Bad gateway</h1>");
      return;
    }
    const answer = await forward(request);
    const body = await answer.text();
    if (how === "drop_after_forwarding") {
      request.socket.destroy();
      return;
    }
    if (how === "502_after_forwarding") {
      response.writeHead(502, { "content-type": "text/html" }).end("<h1>Bad gateway</h1>");
      return;
    }
    response.writeHead(answer.status, { "content-type": "application/json" }).end(body);
  }

  const server = createServer((request, response) => void handle(request, response));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  gateway.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return gateway;
}

async function runTurnThrough(businessServiceUrl: string, script: ScriptedStep[]) {
  const model = createScriptedModel(script);
  const executor = createExecutor({
    db: env.db,
    owner: "executor-1",
    businessPackage: createAftersalesPackage({ businessServiceUrl }),
    model,
    writeDeadlineMs: 200,
    verificationMarginMs: 50,
    verificationRetryDelaysMs: [20, 20],
  });
  return { model, outcome: await executor.runOnce() };
}

const lookUpOrder = { toolCalls: [{ name: "query_order", arguments: { orderId: "O1" } }] };

async function askedAboutOrder(): Promise<string> {
  const taskId = await env.newTask("C1");
  await postCustomerMessage(env.db, taskId, "订单 O1 还能退吗？");
  return taskId;
}

test("an order lookup whose connection is refused waits for the business service", async () => {
  const closed = createServer();
  await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const { port } = closed.address() as AddressInfo;
  await new Promise((resolve) => closed.close(resolve));
  const taskId = await askedAboutOrder();

  const { outcome } = await runTurnThrough(`http://127.0.0.1:${port}`, [lookUpOrder]);

  expect(outcome).toEqual({ taskId, result: "waiting_external" });
});

test.each<Fault>(["drop", "html", 500, 502, 503, 504])(
  "an order lookup met with %s is retried, then waits for the business service",
  async (fault) => {
    const gateway = await startGateway(() => fault);
    const taskId = await askedAboutOrder();

    const { outcome } = await runTurnThrough(gateway.url, [lookUpOrder]);

    expect(outcome).toEqual({ taskId, result: "waiting_external" });
    expect(gateway.received.length).toBeGreaterThanOrEqual(2);
  },
);

test("an order lookup met with one 502 is made again and answered", async () => {
  const gateway = await startGateway((_method, n) => (n === 1 ? 502 : undefined));
  const taskId = await askedAboutOrder();

  const { model, outcome } = await runTurnThrough(gateway.url, [
    lookUpOrder,
    { content: "还可以退。" },
  ]);

  expect(outcome).toEqual({ taskId, result: "waiting_user" });
  expect(lastToolResult(model.requests[1])).toMatchObject({ id: "O1" });
});

const kettleReturn = {
  orderId: "O1",
  lineId: "L1",
  quantity: 1,
  reason: "尺寸不合适",
  returnFeeCents: 800,
};
const submit = { toolCalls: [{ name: "submit_return", arguments: kettleReturn }] };

async function aftersalesOfCustomer(): Promise<unknown[]> {
  return (await env.mock.app.inject({ url: "/customers/C1/aftersales" })).json();
}

test.each<Fault>(["hang", "drop", 503])(
  "a return whose response was lost, with verification met by %s, waits and is then found, with one aftersales order",
  async (fault) => {
    let down = true;
    const gateway = await startGateway((method, n) => {
      if (method === "POST") {
        return n === 1 ? "drop_after_forwarding" : undefined;
      }
      return down ? fault : undefined;
    });
    const taskId = await env.confirmedReturn("C1", kettleReturn);

    const waiting = await runTurnThrough(gateway.url, [submit]);

    expect(waiting.outcome).toEqual({ taskId, result: "waiting_external" });
    expect((await listWriteIntents(env.db, taskId)).map((intent) => intent.state)).toEqual([
      "UNKNOWN",
    ]);

    down = false;
    await wakeDueTasks(env.db, { now: () => new Date(Date.now() + 61_000) });
    const resumed = await runTurnThrough(gateway.url, [{ content: "退货已提交。" }]);

    expect(resumed.outcome).toEqual({ taskId, result: "waiting_user" });
    expect((await listWriteIntents(env.db, taskId)).map((intent) => intent.state)).toEqual([
      "VERIFIED_DONE",
      "CONFIRMED",
    ]);
    expect(await aftersalesOfCustomer()).toHaveLength(1);
  },
);

test("a verification the business service refuses outright hands the task off, since waiting would not change the answer", async () => {
  const gateway = await startGateway((method) =>
    method === "POST" ? "drop_after_forwarding" : 400,
  );
  const taskId = await env.confirmedReturn("C1", kettleReturn);

  const { outcome } = await runTurnThrough(gateway.url, [submit]);

  expect(outcome).toEqual({ taskId, result: "handed_off" });
  expect(await getTask(env.db, taskId)).toMatchObject({
    handoffReason: "VERIFICATION_INCONCLUSIVE",
  });
});

function createAftersalesThrough(businessServiceUrl: string): WriteOperationDeclaration {
  const tool = createAftersalesPackage({ businessServiceUrl }).tools.find(
    (candidate) => candidate.name === "submit_return",
  );
  const operation = tool?.kind === "write" ? tool.operations[0] : undefined;
  if (operation === undefined) {
    throw new Error("submit_return has no write operation");
  }
  return operation;
}

test.each<Fault>([
  500,
  502,
  504,
  { status: 500, code: "INTERNAL_ERROR" },
  { status: 409, code: "IDEMPOTENCY_CONCURRENT_REQUEST" },
])(
  "a write answered %j may have taken effect, so its outcome is unknown rather than unavailable",
  async (fault) => {
    const gateway = await startGateway(() => fault);

    const outcome = await createAftersalesThrough(gateway.url).send({
      parameters: { customerId: "C1", ...kettleReturn },
      operationId: "op-1",
      deadline: new Date(Date.now() + 60_000),
      signal: new AbortController().signal,
    });

    expect(outcome).toEqual({ status: "unknown" });
  },
);

test("a return answered 502 after it was committed is verified and finished in the same turn, with one aftersales order", async () => {
  const gateway = await startGateway((method, n) =>
    method === "POST" && n === 1 ? "502_after_forwarding" : undefined,
  );
  const taskId = await env.confirmedReturn("C1", kettleReturn);

  const { outcome } = await runTurnThrough(gateway.url, [submit, { content: "退货已提交。" }]);

  expect(outcome).toEqual({ taskId, result: "waiting_user" });
  expect((await listWriteIntents(env.db, taskId)).map((intent) => intent.state)).toEqual([
    "VERIFIED_DONE",
    "CONFIRMED",
  ]);
  expect(await aftersalesOfCustomer()).toHaveLength(1);
});
