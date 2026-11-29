import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, expect, test } from "vitest";
import { z } from "zod";
import {
  type BusinessPackage,
  createExecutor,
  createScriptedModel,
  createTask,
  defineReadTool,
  type ExecutionDb,
  type ExecutorOptions,
  getTask,
  postCustomerMessage,
  readStepLog,
  type ScriptedStep,
  ServiceUnavailableError,
} from "./index.ts";
import { type ExecutionTestDatabase, startExecutionTestDatabase } from "./testing.ts";

let database: ExecutionTestDatabase;
let db: ExecutionDb;

beforeAll(async () => {
  database = await startExecutionTestDatabase();
  db = database.db;
});

afterAll(async () => {
  await database.close();
});

// How the stock service fares with one request: turned away (503), never answering, or answering.
type Attempt = "unavailable" | "silent" | "answers";

// A domain-neutral read service the test controls; it records when each request arrived.
function stockService(attempts: Attempt[]) {
  const arrivals: number[] = [];
  const businessPackage: BusinessPackage = {
    systemPrompt: "You answer stock questions.",
    tools: [
      defineReadTool({
        kind: "read",
        name: "look_up_stock",
        description: "Current stock of one item",
        parameters: z.object({ sku: z.string() }),
        volatility: "volatile",
        async run({ sku }, { signal }) {
          arrivals.push(Date.now());
          const attempt = attempts[arrivals.length - 1] ?? "answers";
          if (attempt === "unavailable") {
            return {
              status: "unavailable",
              error: { code: "SERVICE_UNAVAILABLE", message: "retry later" },
            };
          }
          if (attempt === "silent") {
            await sleep(60_000, undefined, { signal });
          }
          return { ok: true, value: { sku, units: 3 } };
        },
      }),
    ],
  };
  return { arrivals, businessPackage };
}

const quickRetries = {
  maxAttempts: 3,
  initialBackoffMs: 50,
  backoffMultiplier: 2,
  requestTimeoutMs: 100,
};

// Timers may fire a millisecond before the wall clock says the wait is over.
const timerSlackMs = 2;

const lookUpA: ScriptedStep = { toolCalls: [{ name: "look_up_stock", arguments: { sku: "A" } }] };

async function runTurnWith(
  businessPackage: BusinessPackage,
  script: ScriptedStep[],
  options: Partial<ExecutorOptions> = {},
) {
  const task = await createTask(db, { customerId: "C1" });
  await postCustomerMessage(db, task.id, "how many A are left?");
  const model = createScriptedModel(script);
  const executor = createExecutor({
    db,
    owner: "executor-1",
    businessPackage,
    model,
    retryPolicy: quickRetries,
    ...options,
  });
  const turn = executor.runOnce();
  return { taskId: task.id, model, turn };
}

test("a read the business service turns away is retried after backing off, and the model sees only its answer", async () => {
  const { arrivals, businessPackage } = stockService(["unavailable", "unavailable", "answers"]);

  const { taskId, model, turn } = await runTurnWith(businessPackage, [
    lookUpA,
    { content: "3 left." },
  ]);
  await turn;

  expect(arrivals).toHaveLength(3);
  const [first = 0, second = 0, third = 0] = arrivals;
  expect(second - first).toBeGreaterThanOrEqual(50 - timerSlackMs);
  expect(third - second).toBeGreaterThanOrEqual(100 - timerSlackMs);
  expect(model.requests[1]?.messages.at(-1)).toMatchObject({
    role: "tool",
    content: '{"sku":"A","units":3}',
  });
  expect((await readStepLog(db, taskId)).map((step) => [step.kind, step.status])).toEqual([
    ["model", "ok"],
    ["tool", "ok"],
    ["model", "ok"],
  ]);
});

test("a read still not answered at its last attempt fails the turn, and nothing of the call is logged", async () => {
  const { arrivals, businessPackage } = stockService(["unavailable", "silent", "unavailable"]);

  const { taskId, turn } = await runTurnWith(businessPackage, [lookUpA, { content: "Never." }]);

  await expect(turn).rejects.toThrow(ServiceUnavailableError);
  await expect(turn).rejects.toMatchObject({ target: "look_up_stock", attempts: 3 });
  expect(arrivals).toHaveLength(3);
  expect((await readStepLog(db, taskId)).map((step) => step.kind)).toEqual(["model"]);
  // Left for its lease to run out, as after a crash.
  expect(await getTask(db, taskId)).toMatchObject({ state: "RUNNING" });
});

test("a read that does not answer within the timeout is abandoned and made again", async () => {
  const { arrivals, businessPackage } = stockService(["silent", "answers"]);

  const { model, turn } = await runTurnWith(businessPackage, [lookUpA, { content: "3 left." }]);
  await turn;

  expect(arrivals).toHaveLength(2);
  const [first = 0, second = 0] = arrivals;
  // The 100 ms timeout, then the 50 ms backoff.
  expect(second - first).toBeGreaterThanOrEqual(150 - timerSlackMs);
  expect(model.requests[1]?.messages.at(-1)).toMatchObject({
    role: "tool",
    content: '{"sku":"A","units":3}',
  });
});
