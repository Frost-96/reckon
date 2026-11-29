import { afterAll, beforeAll, expect, test } from "vitest";
import { z } from "zod";
import {
  type BusinessPackage,
  createExecutor,
  createRun,
  createTask,
  defineReadTool,
  type ExecutionDb,
  getRun,
  getTask,
  listUserVisibleMessages,
  modelOfRun,
  postCustomerMessage,
  readStepLog,
} from "./index.ts";
import { type ExecutionTestDatabase, startExecutionTestDatabase, stockPackage } from "./testing.ts";

let database: ExecutionTestDatabase;
let db: ExecutionDb;

beforeAll(async () => {
  database = await startExecutionTestDatabase();
  db = database.db;
});

afterAll(async () => {
  await database.close();
});

function executor(owner: string) {
  return createExecutor({
    db,
    owner,
    businessPackage: stockPackage({ kettle: 3 }).businessPackage,
    model: modelOfRun(db),
  });
}

test("a task in a run is answered from the script its run brings, whichever executor serves the turn", async () => {
  const run = await createRun(db, {
    scenario: "stock-question",
    config: {
      model: {
        kind: "scripted",
        turns: [
          [
            { toolCalls: [{ name: "look_up_stock", arguments: { sku: "kettle" } }] },
            { content: "水壶还有 3 件。" },
          ],
          [{ content: "不客气。" }],
        ],
      },
    },
  });
  const task = await createTask(db, { customerId: "C1", runId: run.id });

  await postCustomerMessage(db, task.id, "水壶还有货吗？");
  await executor("executor-1").runOnce();
  // A fresh executor, as after a restart: the script position comes from the task, not memory.
  await postCustomerMessage(db, task.id, "谢谢");
  await executor("executor-2").runOnce();

  expect(await listUserVisibleMessages(db, task.id)).toMatchObject([
    { turn: 1, role: "customer", content: "水壶还有货吗？" },
    { turn: 1, role: "agent", content: "水壶还有 3 件。" },
    { turn: 2, role: "customer", content: "谢谢" },
    { turn: 2, role: "agent", content: "不客气。" },
  ]);
});

test("a run's tasks are retried under the run's retry policy, not the executor's default", async () => {
  let arrivals = 0;
  const unavailableStock: BusinessPackage = {
    systemPrompt: "You answer stock questions.",
    tools: [
      defineReadTool({
        kind: "read",
        name: "look_up_stock",
        description: "Current stock of one item",
        parameters: z.object({ sku: z.string() }),
        volatility: "volatile",
        async run() {
          arrivals += 1;
          return {
            status: "unavailable",
            error: { code: "SERVICE_UNAVAILABLE", message: "later" },
          };
        },
      }),
    ],
  };
  const run = await createRun(db, {
    scenario: "stock-question",
    config: {
      model: {
        kind: "scripted",
        turns: [[{ toolCalls: [{ name: "look_up_stock", arguments: { sku: "kettle" } }] }]],
      },
      retryPolicy: { maxAttempts: 2, initialBackoffMs: 10 },
    },
  });
  const task = await createTask(db, { customerId: "C1", runId: run.id });
  await postCustomerMessage(db, task.id, "水壶还有货吗？");

  const turn = createExecutor({
    db,
    owner: "executor-1",
    businessPackage: unavailableStock,
    model: modelOfRun(db),
  }).runOnce();

  await expect(turn).rejects.toMatchObject({ name: "ServiceUnavailableError", attempts: 2 });
  expect(arrivals).toBe(2);
});

test("a run records its arm, the call-level checkpoint arm unless another is given", async () => {
  const model = { kind: "scripted" as const, turns: [] };

  const unspecified = await createRun(db, { scenario: "s", config: { model } });
  const turnRerun = await createRun(db, { scenario: "s", config: { model, arm: "turn_rerun" } });

  expect((await getRun(db, unspecified.id))?.config.arm).toBe("call_checkpoint");
  expect((await getRun(db, turnRerun.id))?.config.arm).toBe("turn_rerun");
  await expect(
    createRun(db, { scenario: "s", config: { model, arm: "no_such_arm" as "turn_rerun" } }),
  ).rejects.toThrow();
});

// A model that keeps looking the same item up and never answers the customer.
const lookingUpForever = Array.from({ length: 5 }, () => ({
  toolCalls: [{ name: "look_up_stock", arguments: { sku: "kettle" } }],
}));

test.each(["call_checkpoint", "turn_rerun"] as const)(
  "a turn that would call the model more often than the run's budget allows is handed off instead, under %s alike",
  async (arm) => {
    const run = await createRun(db, {
      scenario: "stock-question",
      config: {
        model: { kind: "scripted", turns: [lookingUpForever] },
        arm,
        executionBudget: { modelCallsPerTurn: 3 },
      },
    });
    const task = await createTask(db, { customerId: "C1", runId: run.id });
    await postCustomerMessage(db, task.id, "水壶还有货吗？");

    const outcome = await executor("executor-1").runOnce();

    expect(outcome).toEqual({ taskId: task.id, result: "handed_off" });
    expect(await getTask(db, task.id)).toMatchObject({
      state: "HANDED_OFF",
      owner: null,
      handoffReason: "MODEL_CALL_BUDGET_EXCEEDED",
    });
    // Three calls and their lookups; the fourth call was never made.
    expect((await readStepLog(db, task.id)).map((step) => step.kind)).toEqual([
      "model",
      "tool",
      "model",
      "tool",
      "model",
      "tool",
    ]);
  },
);

test("every arm gets the same execution budget unless the run sets one", async () => {
  const model = { kind: "scripted" as const, turns: [] };

  const budgets = await Promise.all(
    (["turn_rerun", "call_checkpoint", "no_verify"] as const).map(async (arm) => {
      const created = await createRun(db, { scenario: "s", config: { model, arm } });
      return (await getRun(db, created.id))?.config.executionBudget;
    }),
  );

  expect(budgets).toEqual([
    { modelCallsPerTurn: 20 },
    { modelCallsPerTurn: 20 },
    { modelCallsPerTurn: 20 },
  ]);
});
