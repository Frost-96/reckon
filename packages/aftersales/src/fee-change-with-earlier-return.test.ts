import {
  ConfirmationNotPendingError,
  createExecutor,
  createScriptedModel,
  createTask,
  type ExecutorOptions,
  type FaultPoint,
  listRechecks,
  listUserVisibleMessages,
  listWriteIntents,
  postCustomerMessage,
  type ScriptedResponse,
  type ScriptedStep,
} from "@reckon/kernel";
import { sweepUntilExpired } from "@reckon/kernel/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createAftersalesPackage } from "./index.ts";
import {
  type AftersalesUnderTest,
  confirmLatestRequest,
  startAftersalesUnderTest,
} from "./test-support.ts";

let env: AftersalesUnderTest;

beforeAll(async () => {
  env = await startAftersalesUnderTest();
});

afterAll(async () => {
  await env.close();
});

beforeEach(async () => {
  await env.mock.reset();
});

const kettle = {
  orderId: "O1",
  lineId: "L1",
  quantity: 1,
  reason: "尺寸不合适",
  returnFeeCents: 800,
};
const mug = { ...kettle, lineId: "L2" };
const mugAtNewFee = { ...mug, returnFeeCents: 1200 };

const call = (name: string, args: unknown): ScriptedResponse => ({
  toolCalls: [{ name, arguments: args }],
});
const submit = (parameters: unknown) => call("submit_return", parameters);
const askToConfirm = (parameters: unknown) =>
  call("request_confirmation", { tool: "submit_return", parameters, message: "请确认退货信息" });
const lookUp: ScriptedResponse = {
  toolCalls: ["query_order", "query_aftersales", "query_aftersales_rules"].map((name) => ({
    name,
    arguments: { orderId: "O1" },
  })),
};

async function runTurn(script: ScriptedStep[], options: Partial<ExecutorOptions> = {}) {
  const model = createScriptedModel(script);
  const executor = createExecutor({
    db: env.db,
    owner: "executor-1",
    businessPackage: createAftersalesPackage({ businessServiceUrl: env.businessServiceUrl }),
    model,
    writeDeadlineMs: 200,
    verificationMarginMs: 100,
    ...options,
  });
  return { model, outcome: await executor.runOnce() };
}

async function crashTurn(
  taskId: string,
  script: ScriptedStep[],
  reached: (point: FaultPoint) => boolean,
): Promise<void> {
  const crash = new Error("executor dropped");
  await expect(
    runTurn(script, {
      leaseSeconds: 0.5,
      heartbeatIntervalMs: 100,
      onFaultPoint(point) {
        if (reached(point)) {
          throw crash;
        }
      },
    }),
  ).rejects.toThrow(crash);
  await sweepUntilExpired(env.db, taskId);
}

async function changeFee(): Promise<void> {
  const response = await env.mock.app.inject({
    method: "POST",
    url: "/admin/business-changes",
    payload: { changes: [{ kind: "return_fee", returnFeeCents: 1200 }] },
  });
  expect(response.statusCode).toBe(204);
}

async function aftersales(): Promise<
  { id: string; lineId: string; returnFeeCents: number; returnShipment: unknown }[]
> {
  return (await env.mock.app.inject({ url: "/customers/C1/aftersales" })).json();
}

async function shipmentRegisteredByOthers(): Promise<void> {
  const [created] = await aftersales();
  const response = await env.mock.app.inject({
    method: "POST",
    url: `/aftersales/${created?.id}/return-shipments`,
    headers: { "idempotency-key": "someone-else" },
    payload: {
      customerId: "C1",
      clientRef: "someone-else",
      deadline: new Date(Date.now() + 60_000).toISOString(),
    },
  });
  expect(response.statusCode).toBe(201);
}

type Earlier = "finished" | "half";

async function kettleReturned(taskId: string, earlier: Earlier): Promise<void> {
  await postCustomerMessage(env.db, taskId, "我要退一个电水壶");
  await runTurn([lookUp, askToConfirm(kettle)]);
  await confirmLatestRequest(env.db, taskId);
  await runTurn([submit(kettle), { content: "电水壶已处理。" }], {
    async onFaultPoint(point) {
      if (
        earlier === "half" &&
        point.name === "after_write_confirmed" &&
        point.operation === "create_aftersales"
      ) {
        await shipmentRegisteredByOthers();
      }
    },
  });
  expect((await listWriteIntents(env.db, taskId)).map((intent) => intent.state)).toEqual([
    "CONFIRMED",
    earlier === "half" ? "REJECTED" : "CONFIRMED",
  ]);
}

const crashes = {
  before_submit: {
    script: [call("query_aftersales", { orderId: "O1" })],
    at: (point: FaultPoint) => point.name === "after_read_before_checkpoint",
    mugIntent: [],
  },
  after_prepared: {
    script: [submit(mug)],
    at: (point: FaultPoint) => point.name === "after_prepared",
    mugIntent: ["PREPARED"],
  },
  after_sent: {
    script: [submit(mug)],
    at: (point: FaultPoint) => point.name === "after_sent",
    mugIntent: ["SENT"],
  },
};
type Crash = keyof typeof crashes;

async function kettleThenMug(earlier: Earlier): Promise<string> {
  const { id: taskId } = await createTask(env.db, { customerId: "C1" });
  await kettleReturned(taskId, earlier);
  await postCustomerMessage(env.db, taskId, "马克杯也要退");
  await runTurn([lookUp, askToConfirm(mug)]);
  return taskId;
}

const mugAftersales = async () =>
  (await aftersales()).filter((record) => record.lineId === mug.lineId);

const feeFoundChanged = {
  tool: "query_aftersales_rules",
  before: expect.objectContaining({ returnFeeCents: 800 }),
  after: expect.objectContaining({ returnFeeCents: 1200 }),
};

const reconfirmedForFee = {
  disposition: "reconfirm",
  reason: { code: "RETURN_FEE_CHANGED" },
  changes: expect.arrayContaining([expect.objectContaining(feeFoundChanged)]),
};

const crashNames = Object.keys(crashes) as Crash[];
const matrix = (["finished", "half"] as const).flatMap((earlier) =>
  crashNames.flatMap((crash) => [true, false].map((checkFee) => ({ earlier, crash, checkFee }))),
);

test.each(matrix)(
  "with the kettle's return $earlier, a fee changed while the confirmed mug is at $crash is reconfirmed and the mug goes out at the new fee (fee check $checkFee)",
  async ({ earlier, crash, checkFee }) => {
    await env.mock.configure({ checkFee });
    const taskId = await kettleThenMug(earlier);
    await confirmLatestRequest(env.db, taskId);
    const { script, at, mugIntent } = crashes[crash];
    await crashTurn(taskId, script, at);
    expect((await listWriteIntents(env.db, taskId)).slice(2).map(({ state }) => state)).toEqual(
      mugIntent,
    );
    await changeFee();

    await runTurn([askToConfirm(mugAtNewFee)]);

    expect(await listRechecks(env.db, taskId)).toMatchObject([reconfirmedForFee]);
    expect(await mugAftersales()).toEqual([]);

    await confirmLatestRequest(env.db, taskId);
    await runTurn([submit(mugAtNewFee), { content: "退货已提交。" }]);

    expect(await mugAftersales()).toMatchObject([
      { returnFeeCents: 1200, returnShipment: { id: expect.any(String) } },
    ]);
  },
);

test("a fee changed while the mug's confirmation request is unanswered voids the request, so the customer can only confirm the new fee", async () => {
  await env.mock.configure({ checkFee: false });
  const taskId = await kettleThenMug("finished");
  const request = (await listUserVisibleMessages(env.db, taskId)).at(-1);
  await postCustomerMessage(env.db, taskId, "运费能便宜点吗？");
  await crashTurn(taskId, crashes.before_submit.script, crashes.before_submit.at);
  await changeFee();

  const peer = await runTurn([{ content: "运费已变为 12 元。" }]);

  expect(await listRechecks(env.db, taskId)).toMatchObject([reconfirmedForFee]);
  const notice = peer.model.requests[0]?.messages.at(-1);
  expect(notice).toMatchObject({
    role: "system",
    content: expect.stringContaining("RETURN_FEE_CHANGED"),
  });
  expect(notice?.content).toContain("尚未答复的确认请求");
  await expect(
    postCustomerMessage(env.db, taskId, "确认", { confirms: request?.seq ?? 0 }),
  ).rejects.toThrow(ConfirmationNotPendingError);
  expect(await mugAftersales()).toEqual([]);
});

test("a fee changed while the customer only asks about the finished kettle says nothing to the model", async () => {
  const { id: taskId } = await createTask(env.db, { customerId: "C1" });
  await kettleReturned(taskId, "finished");
  await postCustomerMessage(env.db, taskId, "退到哪一步了？");
  await crashTurn(taskId, crashes.before_submit.script, crashes.before_submit.at);
  await changeFee();

  const peer = await runTurn([{ content: "退货已受理。" }]);

  expect(await listRechecks(env.db, taskId)).toMatchObject([
    {
      disposition: "continue",
      changes: expect.arrayContaining([expect.objectContaining(feeFoundChanged)]),
    },
  ]);
  expect(peer.model.requests[0]?.messages.filter(({ role }) => role === "system")).toHaveLength(1);
});

test("a fee changed between the two writes of the same line leaves the return going on at the confirmed fee", async () => {
  const { id: taskId } = await createTask(env.db, { customerId: "C1" });
  await postCustomerMessage(env.db, taskId, "我要退一个电水壶");
  await runTurn([lookUp, askToConfirm(kettle)]);
  await confirmLatestRequest(env.db, taskId);
  await crashTurn(taskId, [submit(kettle)], (point) => point.name === "after_write_confirmed");
  await changeFee();
  await runTurn([{ content: "退货已提交。" }]);
  expect(await listRechecks(env.db, taskId)).toMatchObject([
    {
      disposition: "continue",
      changes: expect.arrayContaining([
        expect.objectContaining({ tool: "query_aftersales_rules" }),
      ]),
    },
  ]);
  expect(await aftersales()).toMatchObject([
    { lineId: "L1", returnFeeCents: 800, returnShipment: { id: expect.any(String) } },
  ]);
});
