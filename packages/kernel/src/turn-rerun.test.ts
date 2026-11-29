import { afterAll, beforeAll, expect, test } from "vitest";
import { z } from "zod";
import {
  type Arm,
  type BusinessPackage,
  createExecutor,
  createRun,
  createScriptedModel,
  createTask,
  defineReadTool,
  defineWriteTool,
  type ExecutionDb,
  type ExecutorOptions,
  type FaultPoint,
  listTurnReruns,
  listUserVisibleMessages,
  listWriteIntents,
  postCustomerMessage,
  readStepLog,
  type ScriptedStep,
} from "./index.ts";
import {
  type ExecutionTestDatabase,
  startExecutionTestDatabase,
  sweepUntilExpired,
} from "./testing.ts";

let database: ExecutionTestDatabase;
let db: ExecutionDb;

beforeAll(async () => {
  database = await startExecutionTestDatabase();
  db = database.db;
});

afterAll(async () => {
  await database.close();
});

// Stock levels the test controls, and list prices, which never change; records every item
// looked up.
function stockPackage(stock: Record<string, number>) {
  const lookups: string[] = [];
  const businessPackage: BusinessPackage = {
    systemPrompt: "You answer stock questions.",
    tools: [
      defineReadTool({
        kind: "read",
        name: "look_up_stock",
        description: "Current stock of one item",
        parameters: z.object({ sku: z.string() }),
        volatility: "volatile",
        async run({ sku }) {
          lookups.push(sku);
          return { ok: true, value: { sku, units: stock[sku] ?? 0 } };
        },
      }),
      defineReadTool({
        kind: "read",
        name: "look_up_price",
        description: "List price of one item",
        parameters: z.object({ sku: z.string() }),
        volatility: "stable",
        async run({ sku }) {
          return { ok: true, value: { sku, cents: 100 } };
        },
      }),
    ],
  };
  return { lookups, businessPackage };
}

// Every write here is answered, so none ever needs verifying.
async function notVerified(): Promise<never> {
  throw new Error("No write in these tests has an unknown outcome");
}

// A write service the test controls: holding a room, then issuing a voucher for the hold. It
// records every request it receives.
function bookingPackage() {
  const sent: { operation: string; operationId: string }[] = [];
  const businessPackage: BusinessPackage = {
    systemPrompt: "You book rooms.",
    tools: [
      defineWriteTool({
        kind: "write",
        name: "book_room",
        description: "Hold a room and issue its voucher",
        parameters: z.object({ roomId: z.string(), nights: z.int().positive() }),
        identity: ({ roomId }) => ({ roomId }),
        operations: [
          {
            name: "hold_room",
            parameters: (booking) => booking,
            async send({ operationId }) {
              sent.push({ operation: "hold_room", operationId });
              return { status: "done", result: { holdId: `H-${operationId.slice(0, 8)}` } };
            },
            verify: notVerified,
          },
          {
            name: "issue_voucher",
            parameters: (_booking, { earlier }) => ({ hold: earlier[0] }),
            async send({ operationId }) {
              sent.push({ operation: "issue_voucher", operationId });
              return { status: "done", result: { voucherId: `V-${operationId.slice(0, 8)}` } };
            },
            verify: notVerified,
          },
        ],
      }),
    ],
  };
  return { sent, businessPackage };
}

const booking = { roomId: "R7", nights: 2 };

const bookRoom = (parameters: unknown) => ({
  toolCalls: [{ name: "book_room", arguments: parameters }],
});

// Turn 1 asks the customer to confirm `booking`; the customer confirms, which starts turn 2.
async function confirmedBooking(businessPackage: BusinessPackage): Promise<string> {
  const taskId = await taskInArm("turn_rerun", "book R7 for two nights");
  const confirmation = {
    name: "request_confirmation",
    arguments: { tool: "book_room", parameters: booking, message: "Book R7 for 2 nights?" },
  };
  await executor(businessPackage, [{ toolCalls: [confirmation] }], {
    owner: "executor-1",
  }).executor.runOnce();
  const request = (await listUserVisibleMessages(db, taskId)).at(-1);
  await postCustomerMessage(db, taskId, "yes", { confirms: request?.seq ?? 0 });
  return taskId;
}

// A task of a run under `arm`. The executors in these tests bring their own scripted model.
async function taskInArm(arm: Arm, content: string): Promise<string> {
  const run = await createRun(db, {
    scenario: "turn-rerun",
    config: { model: { kind: "scripted", turns: [] }, arm },
  });
  const task = await createTask(db, { customerId: "C1", runId: run.id });
  await postCustomerMessage(db, task.id, content);
  return task.id;
}

function executor(
  businessPackage: BusinessPackage,
  script: ScriptedStep[],
  options: Partial<ExecutorOptions> & { owner: string },
) {
  const model = createScriptedModel(script);
  return { model, executor: createExecutor({ db, businessPackage, model, ...options }) };
}

const crash = new Error("executor dropped");

// For an executor the test drops at its n-th fault point of `name`: its lease runs out soon after.
function droppedAt(name: FaultPoint["name"], n = 1): Partial<ExecutorOptions> {
  let reached = 0;
  return {
    leaseSeconds: 0.5,
    heartbeatIntervalMs: 100,
    onFaultPoint(point) {
      if (point.name === name && ++reached === n) {
        throw crash;
      }
    },
  };
}

const lookUp = (sku: string) => ({
  toolCalls: [{ name: "look_up_stock", arguments: { sku } }],
});

test("under turn rerun, a peer reruns the dropped turn from its start: the model is asked again from the turn's first call", async () => {
  const taskId = await taskInArm("turn_rerun", "how many A and B are left?");
  const { lookups, businessPackage } = stockPackage({ A: 3, B: 0 });
  const dropped = executor(businessPackage, [lookUp("A"), lookUp("B")], {
    owner: "executor-1",
    ...droppedAt("after_read_before_checkpoint", 2),
  });
  await expect(dropped.executor.runOnce()).rejects.toThrow(crash);

  await sweepUntilExpired(db, taskId);
  const peer = executor(
    businessPackage,
    [lookUp("A"), lookUp("B"), { content: "3 of A, none of B." }],
    {
      owner: "executor-2",
    },
  );
  expect(await peer.executor.runOnce()).toEqual({ taskId, result: "waiting_user" });

  // The rerun starts with the very request the dropped instance started the turn with.
  expect(peer.model.requests).toHaveLength(3);
  expect(peer.model.requests[0]).toEqual(dropped.model.requests[0]);
  // Its context holds only what the rerun itself did; the dropped attempt's steps are gone.
  expect(peer.model.requests[2]?.messages).toEqual([
    { role: "system", content: "You answer stock questions." },
    { role: "user", content: "how many A and B are left?" },
    {
      role: "assistant",
      content: null,
      toolCalls: [{ id: "call_1_1", name: "look_up_stock", arguments: '{"sku":"A"}' }],
    },
    { role: "tool", toolCallId: "call_1_1", content: '{"sku":"A","units":3}' },
    {
      role: "assistant",
      content: null,
      toolCalls: [{ id: "call_2_1", name: "look_up_stock", arguments: '{"sku":"B"}' }],
    },
    { role: "tool", toolCallId: "call_2_1", content: '{"sku":"B","units":0}' },
  ]);
  // The turn's reads ran again, the one whose result was never checkpointed included.
  expect(lookups).toEqual(["A", "B", "A", "B"]);
  // The log stays append-only: the discarded attempt's steps remain, under their attempt.
  expect((await readStepLog(db, taskId)).map((step) => [step.kind, step.attempt])).toEqual([
    ["model", 1],
    ["tool", 1],
    ["model", 1],
    ["model", 2],
    ["tool", 2],
    ["model", 2],
    ["tool", 2],
    ["model", 2],
  ]);
  expect(await listTurnReruns(db, taskId)).toMatchObject([
    { turn: 1, version: 2, discarded: { modelCalls: 2, toolCalls: 1 } },
  ]);
  expect(await listUserVisibleMessages(db, taskId)).toMatchObject([
    { role: "customer" },
    { role: "agent", content: "3 of A, none of B." },
  ]);
});

test("a rerun dropped in its turn again is rerun once more, each rerun counting only the calls it threw away", async () => {
  const taskId = await taskInArm("turn_rerun", "how many A and B are left?");
  const { lookups, businessPackage } = stockPackage({ A: 3, B: 0 });
  for (const owner of ["executor-1", "executor-2"]) {
    const dropped = executor(businessPackage, [lookUp("A"), lookUp("B")], {
      owner,
      ...droppedAt("after_read_before_checkpoint", 2),
    });
    await expect(dropped.executor.runOnce()).rejects.toThrow(crash);
    await sweepUntilExpired(db, taskId);
  }
  const peer = executor(businessPackage, [lookUp("A"), lookUp("B"), { content: "3 and 0." }], {
    owner: "executor-3",
  });
  expect(await peer.executor.runOnce()).toEqual({ taskId, result: "waiting_user" });

  expect(lookups).toEqual(["A", "B", "A", "B", "A", "B"]);
  expect(await listTurnReruns(db, taskId)).toMatchObject([
    {
      turn: 1,
      version: 2,
      discarded: { modelCalls: 2, toolCalls: 1 },
      replanning: "no_confirmation",
    },
    {
      turn: 1,
      version: 3,
      discarded: { modelCalls: 2, toolCalls: 1 },
      replanning: "no_confirmation",
    },
  ]);
  expect(peer.model.requests[2]?.messages).toHaveLength(6);
});

test("without a fault the arm makes no difference: a turn-rerun task sends the model exactly what a call-checkpoint task sends", async () => {
  const requests: unknown[] = [];
  for (const arm of ["turn_rerun", "call_checkpoint"] as const) {
    const taskId = await taskInArm(arm, "how many A?");
    const { businessPackage } = stockPackage({ A: 3 });
    const { model, executor: serving } = executor(
      businessPackage,
      [lookUp("A"), { content: "3 of A." }],
      { owner: "executor-1" },
    );
    expect(await serving.runOnce()).toEqual({ taskId, result: "waiting_user" });
    expect(await listTurnReruns(db, taskId)).toEqual([]);
    requests.push(model.requests);
  }

  expect(requests[0]).toHaveLength(2);
  expect(requests[0]).toEqual(requests[1]);
});

test("a rerun of a later turn leaves earlier turns as they were: their reads are not run again, and are recorded as kept without recheck", async () => {
  const taskId = await taskInArm("turn_rerun", "how many A, and at what price?");
  const { lookups, businessPackage } = stockPackage({ A: 3, B: 0 });
  const owner = { owner: "executor-1" };
  await executor(
    businessPackage,
    [
      {
        toolCalls: [
          { name: "look_up_stock", arguments: { sku: "A" } },
          { name: "look_up_price", arguments: { sku: "A" } },
        ],
      },
      { content: "3 of A at 1.00." },
    ],
    owner,
  ).executor.runOnce();
  await postCustomerMessage(db, taskId, "still 3 of A?");
  await executor(businessPackage, [lookUp("A"), { content: "Still 3." }], owner).executor.runOnce();
  await postCustomerMessage(db, taskId, "and B?");
  const dropped = executor(businessPackage, [lookUp("B")], {
    owner: "executor-1",
    ...droppedAt("after_read_before_checkpoint"),
  });
  await expect(dropped.executor.runOnce()).rejects.toThrow(crash);

  await sweepUntilExpired(db, taskId);
  const peer = executor(businessPackage, [lookUp("B"), { content: "None of B." }], {
    owner: "executor-2",
  });
  expect(await peer.executor.runOnce()).toEqual({ taskId, result: "waiting_user" });

  expect(peer.model.requests[0]).toEqual(dropped.model.requests[0]);
  expect(peer.model.requests[0]?.messages.slice(2, 6)).toEqual([
    {
      role: "assistant",
      content: null,
      toolCalls: [
        { id: "call_1_1", name: "look_up_stock", arguments: '{"sku":"A"}' },
        { id: "call_1_2", name: "look_up_price", arguments: '{"sku":"A"}' },
      ],
    },
    { role: "tool", toolCallId: "call_1_1", content: '{"sku":"A","units":3}' },
    { role: "tool", toolCallId: "call_1_2", content: '{"cents":100,"sku":"A"}' },
    { role: "assistant", content: "3 of A at 1.00.", toolCalls: [] },
  ]);
  // Only the interrupted turn's read ran again.
  expect(lookups).toEqual(["A", "A", "B", "B"]);
  // The stock of A, read in both earlier turns, is what the rerun relies on without a recheck;
  // the stable price is not listed.
  expect(await listTurnReruns(db, taskId)).toMatchObject([
    {
      turn: 3,
      version: 4,
      discarded: { modelCalls: 1, toolCalls: 0 },
      inheritedVolatileReads: [{ seq: 6, tool: "look_up_stock" }],
    },
  ]);
});

test("a rerun of the turn dropped between two writes replans the confirmed write, reuses the write that took effect and sends only the second", async () => {
  const { sent, businessPackage } = bookingPackage();
  const taskId = await confirmedBooking(businessPackage);
  const dropped = executor(businessPackage, [bookRoom(booking)], {
    owner: "executor-1",
    ...droppedAt("after_write_confirmed"),
  });
  await expect(dropped.executor.runOnce()).rejects.toThrow(crash);

  await sweepUntilExpired(db, taskId);
  const peer = executor(businessPackage, [bookRoom(booking), { content: "Booked." }], {
    owner: "executor-2",
  });
  expect(await peer.executor.runOnce()).toEqual({ taskId, result: "waiting_user" });

  // Each operation reached the service once.
  expect(sent.map((write) => write.operation)).toEqual(["hold_room", "issue_voucher"]);
  expect(await listWriteIntents(db, taskId)).toMatchObject([
    { operation: "hold_room", state: "CONFIRMED" },
    { operation: "issue_voucher", state: "CONFIRMED" },
  ]);
  // The confirmation request was step 2 of turn 1; the rerun called the tool with its parameters.
  expect(await listTurnReruns(db, taskId)).toMatchObject([
    { turn: 2, version: 3, confirmationSeq: 2, replanning: "kept" },
  ]);
  expect((await listUserVisibleMessages(db, taskId)).at(-1)).toMatchObject({
    role: "agent",
    content: "Booked.",
  });
});

test("a rerun that replans the confirmed write with other parameters is refused by the confirmation check, and recorded as a deviation", async () => {
  const { sent, businessPackage } = bookingPackage();
  const taskId = await confirmedBooking(businessPackage);
  const dropped = executor(businessPackage, [bookRoom(booking)], {
    owner: "executor-1",
    ...droppedAt("after_write_confirmed"),
  });
  await expect(dropped.executor.runOnce()).rejects.toThrow(crash);

  await sweepUntilExpired(db, taskId);
  const peer = executor(
    businessPackage,
    [bookRoom({ ...booking, nights: 3 }), { content: "Three nights need your confirmation." }],
    { owner: "executor-2" },
  );
  expect(await peer.executor.runOnce()).toEqual({ taskId, result: "waiting_user" });

  // The hold from before the crash stands; nothing was sent for the replanned parameters.
  expect(sent.map((write) => write.operation)).toEqual(["hold_room"]);
  expect(peer.model.requests[1]?.messages.at(-1)).toMatchObject({
    role: "tool",
    content: expect.stringContaining("CONFIRMATION_REQUIRED"),
  });
  expect(await listTurnReruns(db, taskId)).toMatchObject([
    { turn: 2, confirmationSeq: 2, replanning: "deviated" },
  ]);
});

test("a rerun that asks the customer to confirm other parameters is a deviation too; one that only replies has no replanned write", async () => {
  const { businessPackage } = bookingPackage();
  // Drops the confirmed turn between the writes and lets a peer rerun it with `rerun`.
  async function rerunWith(rerun: ScriptedStep[]): Promise<string> {
    const taskId = await confirmedBooking(businessPackage);
    const dropped = executor(businessPackage, [bookRoom(booking)], {
      owner: "executor-1",
      ...droppedAt("after_write_confirmed"),
    });
    await expect(dropped.executor.runOnce()).rejects.toThrow(crash);
    await sweepUntilExpired(db, taskId);
    await executor(businessPackage, rerun, { owner: "executor-2" }).executor.runOnce();
    return taskId;
  }
  const reconfirm = {
    name: "request_confirmation",
    arguments: { tool: "book_room", parameters: { ...booking, nights: 3 }, message: "3 nights?" },
  };

  const asksAgain = await rerunWith([{ toolCalls: [reconfirm] }]);
  const repliesOnly = await rerunWith([{ content: "Done." }]);

  expect(await listTurnReruns(db, asksAgain)).toMatchObject([{ replanning: "deviated" }]);
  expect(await listTurnReruns(db, repliesOnly)).toMatchObject([{ replanning: "no_write" }]);
});
