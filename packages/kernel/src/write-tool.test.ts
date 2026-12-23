import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  type BusinessPackage,
  ConfirmationNotPendingError,
  createExecutor,
  createScriptedModel,
  defaultExternalWait,
  type ExecutionDb,
  type ExecutorOptions,
  getTask,
  listLeaseEvents,
  listUserVisibleMessages,
  listWriteIntents,
  postCustomerMessage,
  readStepLog,
  type ScriptedStep,
  type WriteIntent,
  wakeDueTasks,
} from "./index.ts";
import {
  bookingService,
  type ExecutionTestDatabase,
  lastToolResult,
  type RunSettingsInput,
  type SentWrite,
  startExecutionTestDatabase,
  sweepUntilExpired,
  taskWithMessage,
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

async function runTurnWith(
  businessPackage: BusinessPackage,
  script: ScriptedStep[],
  options: Partial<ExecutorOptions> = {},
) {
  const model = createScriptedModel(script);
  const executor = createExecutor({ db, owner: "executor-1", businessPackage, model, ...options });
  const outcome = await executor.runOnce();
  return { model, outcome };
}

const booking = { roomId: "R7", nights: 2, guest: "Ada" };

const shortLease = { leaseSeconds: 0.5, heartbeatIntervalMs: 100 };

function requestConfirmation(parameters: unknown, message = "Book R7 for 2 nights?") {
  return { name: "request_confirmation", arguments: { tool: "book_room", parameters, message } };
}

async function requestedConfirmation(taskId: string): Promise<number> {
  const messages = await listUserVisibleMessages(db, taskId);
  const request = messages.findLast((m) => m.payload?.kind === "confirmation_request");
  if (request === undefined) {
    throw new Error("No confirmation was requested");
  }
  return request.seq;
}

async function confirmedTask(
  businessPackage: BusinessPackage,
  parameters: unknown,
  settings?: RunSettingsInput,
) {
  const taskId = await taskWithMessage(db, "book R7 for two nights for Ada", settings);
  await runTurnWith(businessPackage, [{ toolCalls: [requestConfirmation(parameters)] }]);
  await postCustomerMessage(db, taskId, "yes", { confirms: await requestedConfirmation(taskId) });
  return taskId;
}

test("request_confirmation ends the turn and shows the customer the normalized parameters", async () => {
  const { sent, businessPackage } = bookingService();
  const taskId = await taskWithMessage(db, "book R7 for two nights for Ada");

  const { model } = await runTurnWith(businessPackage, [
    {
      toolCalls: [
        requestConfirmation({ ...booking, guest: "  Ada " }),
        { name: "book_room", arguments: booking },
      ],
    },
  ]);

  expect(sent).toEqual([]);
  expect(model.requests).toHaveLength(1);
  expect(await getTask(db, taskId)).toMatchObject({ state: "WAITING_USER" });
  expect((await listUserVisibleMessages(db, taskId)).at(-1)).toMatchObject({
    seq: 2,
    role: "agent",
    content: "Book R7 for 2 nights?",
    payload: { kind: "confirmation_request", tool: "book_room", parameters: booking },
  });
  expect((await readStepLog(db, taskId)).at(-1)).toMatchObject({
    input: { name: "book_room" },
    output: { error: { code: "NOT_EXECUTED" } },
  });
});

test("a write tool call without the customer's confirmation is refused before anything is written", async () => {
  const { sent, businessPackage } = bookingService();
  const taskId = await taskWithMessage(db, "book R7 for two nights for Ada");

  const { model } = await runTurnWith(businessPackage, [
    { toolCalls: [{ name: "book_room", arguments: booking }] },
    { content: "Please confirm the booking first." },
  ]);

  expect(lastToolResult(model.requests[1])).toMatchObject({
    error: { code: "CONFIRMATION_REQUIRED", message: expect.stringContaining("需要用户确认") },
  });
  expect(sent).toEqual([]);
  expect(await listWriteIntents(db, taskId)).toEqual([]);
});

test("once the customer confirms, one call writes through both operations in order", async () => {
  let taskId = "";
  const statesAtSend: Pick<WriteIntent, "operation" | "state" | "deadline">[][] = [];
  const { sent, businessPackage } = bookingService({
    async onSend() {
      const intents = await listWriteIntents(db, taskId);
      statesAtSend.push(
        intents.map(({ operation, state, deadline }) => ({ operation, state, deadline })),
      );
    },
  });
  taskId = await confirmedTask(businessPackage, booking);

  const { model } = await runTurnWith(
    businessPackage,
    [{ toolCalls: [{ name: "book_room", arguments: booking }] }, { content: "Booked." }],
    { now: () => new Date("2030-01-01T00:00:00.000Z"), writeDeadlineMs: 5000 },
  );

  expect(model.requests[0]?.messages.at(-1)).toEqual({
    role: "user",
    content:
      '{"confirmed":{"parameters":{"guest":"Ada","nights":2,"roomId":"R7"},"tool":"book_room"},"message":"yes"}',
  });
  const deadline = new Date("2030-01-01T00:00:05.000Z");
  const [hold, voucher] = sent;
  expect(sent).toHaveLength(2);
  expect(hold).toMatchObject({ operation: "hold_room", deadline });
  expect(hold?.parameters).toEqual({ customerId: "C1", ...booking });
  expect(voucher).toMatchObject({ operation: "issue_voucher", deadline });
  const holdId = `H-${hold?.operationId.slice(0, 8)}`;
  const voucherId = `V-${voucher?.operationId.slice(0, 8)}`;
  expect(voucher?.parameters).toEqual({ holdId });
  expect(statesAtSend).toEqual([
    [{ operation: "hold_room", state: "SENT", deadline }],
    [
      { operation: "hold_room", state: "CONFIRMED", deadline },
      { operation: "issue_voucher", state: "SENT", deadline },
    ],
  ]);
  expect(await listWriteIntents(db, taskId)).toMatchObject([
    { operationId: hold?.operationId, state: "CONFIRMED", result: { holdId } },
    { operationId: voucher?.operationId, state: "CONFIRMED", result: { voucherId } },
  ]);
  expect(lastToolResult(model.requests[1])).toEqual({
    hold_room: { holdId },
    issue_voucher: { voucherId },
  });
});

test("a confirmation covers only the parameters the customer confirmed", async () => {
  const { sent, businessPackage } = bookingService();
  const taskId = await confirmedTask(businessPackage, booking);

  const { model } = await runTurnWith(businessPackage, [
    { toolCalls: [{ name: "book_room", arguments: { ...booking, nights: 3 } }] },
    { content: "Three nights need your confirmation first." },
  ]);

  expect(lastToolResult(model.requests[1])).toMatchObject({
    error: { code: "CONFIRMATION_REQUIRED" },
  });
  expect(sent).toEqual([]);
  expect(await listWriteIntents(db, taskId)).toEqual([]);
});

test("asking to confirm changed parameters makes the earlier confirmation lapse", async () => {
  const { sent, businessPackage } = bookingService();
  const taskId = await confirmedTask(businessPackage, booking);
  const earlier = await requestedConfirmation(taskId);
  await runTurnWith(businessPackage, [
    { toolCalls: [requestConfirmation({ ...booking, nights: 3 }, "Three nights then?")] },
  ]);
  await postCustomerMessage(db, taskId, "let me think");

  const { model } = await runTurnWith(businessPackage, [
    { toolCalls: [{ name: "book_room", arguments: booking }] },
    { content: "Shall I book two nights after all?" },
  ]);

  expect(lastToolResult(model.requests[1])).toMatchObject({
    error: { code: "CONFIRMATION_REQUIRED" },
  });
  expect(sent).toEqual([]);
  await expect(postCustomerMessage(db, taskId, "yes", { confirms: earlier })).rejects.toThrow(
    ConfirmationNotPendingError,
  );
});

const capitalRoom = {
  normalize: (parameters: { roomId: string }) => ({
    ...parameters,
    roomId: parameters.roomId.toUpperCase(),
  }),
};

test("the write tool's normalization is what the customer confirms, and a call written another way writes under it", async () => {
  const { sent, businessPackage } = bookingService({ tool: capitalRoom });
  const taskId = await taskWithMessage(db, "book r7 for two nights");

  await runTurnWith(businessPackage, [
    { toolCalls: [requestConfirmation({ roomId: "r7", nights: 2 })] },
  ]);
  expect((await listUserVisibleMessages(db, taskId)).at(-1)?.payload).toEqual({
    kind: "confirmation_request",
    tool: "book_room",
    parameters: { roomId: "R7", nights: 2 },
    fields: [
      { label: "roomId", value: "R7" },
      { label: "nights", value: "2" },
    ],
  });
  await postCustomerMessage(db, taskId, "yes", { confirms: await requestedConfirmation(taskId) });
  const { model } = await runTurnWith(businessPackage, [
    { toolCalls: [{ name: "book_room", arguments: { roomId: "r7", nights: 2 } }] },
    { toolCalls: [{ name: "book_room", arguments: { roomId: "R7", nights: 2 } }] },
    { content: "Booked." },
  ]);

  expect(sent.map(({ operation, parameters }) => [operation, parameters])).toEqual([
    ["hold_room", { customerId: "C1", roomId: "R7", nights: 2 }],
    ["issue_voucher", { holdId: expect.any(String) }],
  ]);
  expect(lastToolResult(model.requests[1])).toMatchObject({ hold_room: {}, issue_voucher: {} });
  expect(lastToolResult(model.requests[2])).toEqual(lastToolResult(model.requests[1]));
});

test("a write tool declared as needing no confirmation writes at once, and no confirmation is offered for it", async () => {
  const { sent, businessPackage } = bookingService({ tool: { requiresConfirmation: false } });
  await taskWithMessage(db, "book R7");

  const { model } = await runTurnWith(businessPackage, [
    { toolCalls: [{ name: "book_room", arguments: { roomId: "R7" } }] },
    { content: "Booked." },
  ]);

  expect(sent.map((write) => write.operation)).toEqual(["hold_room", "issue_voucher"]);
  expect(lastToolResult(model.requests[1])).toMatchObject({ hold_room: {}, issue_voucher: {} });
  expect(model.requests[0]?.tools.map((tool) => tool.name)).toEqual(["book_room", "ask_user"]);
});

test("a business rejection ends the write: the intent is REJECTED and the model gets the reason", async () => {
  const rejection = { code: "ROOM_TAKEN", message: "R7 is taken for those nights" };
  const { sent, businessPackage } = bookingService({ rejections: { hold_room: rejection } });
  const taskId = await confirmedTask(businessPackage, booking);

  const { model } = await runTurnWith(businessPackage, [
    { toolCalls: [{ name: "book_room", arguments: booking }] },
    { toolCalls: [{ name: "book_room", arguments: booking }] },
    { content: "Sorry, R7 is taken." },
  ]);

  const refused = { error: { ...rejection, operation: "hold_room" } };
  expect(lastToolResult(model.requests[1])).toEqual(refused);
  expect(lastToolResult(model.requests[2])).toEqual(refused);
  expect(sent.map((write) => write.operation)).toEqual(["hold_room"]);
  expect(await listWriteIntents(db, taskId)).toMatchObject([
    { operation: "hold_room", state: "REJECTED", error: rejection },
  ]);
});

const quickRetries = {
  maxAttempts: 3,
  initialBackoffMs: 50,
  backoffMultiplier: 2,
  requestTimeoutMs: 1000,
};

const quickRetriesThenProbe = {
  retryPolicy: quickRetries,
  externalWait: { ...defaultExternalWait, initialProbeDelayMs: 1 },
};

const timerSlackMs = 2;

test("a write turned away with 503 is resent under the same operation ID with a fresh deadline after backing off", async () => {
  const { sent, businessPackage } = bookingService({ unavailable: { hold_room: 2 } });
  const taskId = await confirmedTask(businessPackage, booking, { retryPolicy: quickRetries });

  const { model } = await runTurnWith(businessPackage, [
    { toolCalls: [{ name: "book_room", arguments: booking }] },
    { content: "Booked." },
  ]);

  expect(sent.map((write) => write.operation)).toEqual([
    "hold_room",
    "hold_room",
    "hold_room",
    "issue_voucher",
  ]);
  const [first, second, third] = sent;
  expect(new Set([first, second, third].map((write) => write?.operationId)).size).toBe(1);
  const deadlineOf = (write: SentWrite | undefined) => write?.deadline.getTime() ?? Number.NaN;
  expect(deadlineOf(second) - deadlineOf(first)).toBeGreaterThanOrEqual(50 - timerSlackMs);
  expect(deadlineOf(third) - deadlineOf(second)).toBeGreaterThanOrEqual(100 - timerSlackMs);
  expect(model.requests).toHaveLength(2);
  expect(lastToolResult(model.requests[1])).toEqual({
    hold_room: { holdId: `H-${first?.operationId.slice(0, 8)}` },
    issue_voucher: { voucherId: `V-${sent[3]?.operationId.slice(0, 8)}` },
  });
  expect((await listWriteIntents(db, taskId)).map((intent) => intent.state)).toEqual([
    "CONFIRMED",
    "CONFIRMED",
  ]);
});

test("a write still turned away at its last attempt leaves the task waiting for the service, unsent; at the probe the next holder sends it", async () => {
  const { sent, businessPackage } = bookingService({ unavailable: { hold_room: 3 } });
  const taskId = await confirmedTask(businessPackage, booking, quickRetriesThenProbe);
  const givingUp = createExecutor({
    db,
    owner: "executor-1",
    businessPackage,
    model: createScriptedModel([{ toolCalls: [{ name: "book_room", arguments: booking }] }]),
    ...shortLease,
  });

  expect(await givingUp.runOnce()).toEqual({ taskId, result: "waiting_external" });

  expect(sent.map((write) => write.operation)).toEqual(["hold_room", "hold_room", "hold_room"]);
  expect(await listWriteIntents(db, taskId)).toMatchObject([
    { operation: "hold_room", state: "PREPARED", deadline: null },
  ]);
  expect(await getTask(db, taskId)).toMatchObject({ state: "WAITING_EXTERNAL", owner: null });

  await sleep(5);
  expect(await wakeDueTasks(db)).toContain(taskId);
  await runTurnWith(businessPackage, [{ content: "Booked." }], { owner: "executor-2" });

  expect(sent.map((write) => write.operation)).toEqual([
    "hold_room",
    "hold_room",
    "hold_room",
    "hold_room",
    "issue_voucher",
  ]);
  expect(new Set(sent.slice(0, 4).map((write) => write.operationId)).size).toBe(1);
  expect((await listWriteIntents(db, taskId)).map((intent) => intent.state)).toEqual([
    "CONFIRMED",
    "CONFIRMED",
  ]);
});

test("a write refused for arriving past its deadline is resent under the same operation ID with a fresh deadline", async () => {
  const { sent, verifications, businessPackage } = bookingService({
    delivery: (operation, n) => (operation === "hold_room" && n === 1 ? "late" : "answer"),
  });
  const taskId = await confirmedTask(businessPackage, booking, { retryPolicy: quickRetries });

  await runTurnWith(businessPackage, [
    { toolCalls: [{ name: "book_room", arguments: booking }] },
    { content: "Booked." },
  ]);

  expect(sent.map((write) => write.operation)).toEqual(["hold_room", "hold_room", "issue_voucher"]);
  const [late, resent] = sent;
  expect(resent?.operationId).toBe(late?.operationId);
  expect(resent?.deadline.getTime()).toBeGreaterThan(late?.deadline.getTime() ?? Number.NaN);
  expect(verifications).toEqual([]);
  expect(await listWriteIntents(db, taskId)).toMatchObject([
    { operation: "hold_room", state: "CONFIRMED", deadline: resent?.deadline },
    { operation: "issue_voucher", state: "CONFIRMED" },
  ]);
});

test("a write refused past its deadline at every attempt waits for the service still SENT, and the next holder verifies before sending it again", async () => {
  const { sent, verifications, businessPackage } = bookingService({
    delivery: (operation, n) => (operation === "hold_room" && n <= 3 ? "late" : "answer"),
  });
  const taskId = await confirmedTask(businessPackage, booking, quickRetriesThenProbe);
  const givingUp = createExecutor({
    db,
    owner: "executor-1",
    businessPackage,
    model: createScriptedModel([{ toolCalls: [{ name: "book_room", arguments: booking }] }]),
    writeDeadlineMs: 50,
    verificationMarginMs: 10,
    ...shortLease,
  });

  expect(await givingUp.runOnce()).toEqual({ taskId, result: "waiting_external" });

  expect(sent.map((write) => write.operation)).toEqual(["hold_room", "hold_room", "hold_room"]);
  expect(await listWriteIntents(db, taskId)).toMatchObject([
    { operation: "hold_room", state: "SENT", deadline: sent[2]?.deadline },
  ]);

  await sleep(5);
  expect(await wakeDueTasks(db)).toContain(taskId);
  await runTurnWith(businessPackage, [{ content: "Booked." }], {
    owner: "executor-2",
    writeDeadlineMs: 50,
    verificationMarginMs: 10,
  });

  expect(verifications.map((asked) => asked.operation)).toEqual(["hold_room"]);
  expect(sent.map((write) => write.operation)).toEqual([
    "hold_room",
    "hold_room",
    "hold_room",
    "hold_room",
    "issue_voucher",
  ]);
  expect((await listWriteIntents(db, taskId)).map((intent) => intent.state)).toEqual([
    "CONFIRMED",
    "CONFIRMED",
  ]);
});

test("an intent still PREPARED is sent with newly confirmed parameters under its original operation ID", async () => {
  const { sent, businessPackage } = bookingService();
  const taskId = await confirmedTask(businessPackage, booking);
  const crash = new Error("executor dropped right after PREPARED");
  const crashing = createExecutor({
    db,
    owner: "executor-1",
    businessPackage,
    model: createScriptedModel([{ toolCalls: [{ name: "book_room", arguments: booking }] }]),
    ...shortLease,
    onFaultPoint(point) {
      if (point.name === "after_prepared") {
        throw crash;
      }
    },
  });
  await expect(crashing.runOnce()).rejects.toThrow(crash);
  const [prepared] = await listWriteIntents(db, taskId);
  expect(prepared).toMatchObject({ operation: "hold_room", state: "PREPARED" });

  await sweepUntilExpired(db, taskId);
  await database.pool.query("UPDATE confirmations SET status = 'INVALIDATED' WHERE task_id = $1", [
    taskId,
  ]);
  const changed = { ...booking, nights: 3 };
  const resumed = await runTurnWith(
    businessPackage,
    [{ toolCalls: [requestConfirmation(changed, "Three nights instead?")] }],
    { owner: "executor-2" },
  );
  expect(lastToolResult(resumed.model.requests[0])).toMatchObject({
    error: { code: "CONFIRMATION_REQUIRED" },
  });
  expect(sent).toEqual([]);
  await postCustomerMessage(db, taskId, "yes, three", {
    confirms: await requestedConfirmation(taskId),
  });

  await runTurnWith(businessPackage, [
    { toolCalls: [{ name: "book_room", arguments: changed }] },
    { content: "Booked for three nights." },
  ]);

  expect(sent.map(({ operation, operationId }) => [operation, operationId])).toEqual([
    ["hold_room", prepared?.operationId],
    ["issue_voucher", expect.any(String)],
  ]);
  expect(sent[0]?.parameters).toEqual({ customerId: "C1", ...changed });
  expect(await listWriteIntents(db, taskId)).toMatchObject([
    { operationId: prepared?.operationId, state: "CONFIRMED", parameters: sent[0]?.parameters },
    { operation: "issue_voucher", state: "CONFIRMED" },
  ]);
});

test("running the call again after its first operation took effect writes only the second", async () => {
  const { sent, businessPackage } = bookingService();
  const taskId = await confirmedTask(businessPackage, booking);
  const crash = new Error("executor dropped between the two writes");
  const crashing = createExecutor({
    db,
    owner: "executor-1",
    businessPackage,
    model: createScriptedModel([{ toolCalls: [{ name: "book_room", arguments: booking }] }]),
    ...shortLease,
    onFaultPoint(point) {
      if (point.name === "after_write_confirmed" && point.operation === "hold_room") {
        throw crash;
      }
    },
  });
  await expect(crashing.runOnce()).rejects.toThrow(crash);
  await sweepUntilExpired(db, taskId);

  const { model } = await runTurnWith(businessPackage, [{ content: "Booked." }], {
    owner: "executor-2",
  });

  expect(sent.map((write) => write.operation)).toEqual(["hold_room", "issue_voucher"]);
  const holdId = `H-${sent[0]?.operationId.slice(0, 8)}`;
  expect(sent[1]?.parameters).toEqual({ holdId });
  expect(lastToolResult(model.requests[0])).toEqual({
    hold_room: { holdId },
    issue_voucher: { voucherId: `V-${sent[1]?.operationId.slice(0, 8)}` },
  });
  expect((await listWriteIntents(db, taskId)).map((intent) => intent.state)).toEqual([
    "CONFIRMED",
    "CONFIRMED",
  ]);
});

test("an instance stalled after PREPARED that wakes after the takeover never sends the write", async () => {
  const { sent, businessPackage } = bookingService();
  const taskId = await confirmedTask(businessPackage, booking);
  let frozen!: () => void;
  let wake!: () => void;
  const reachedFaultPoint = new Promise<void>((resolve) => {
    frozen = resolve;
  });
  const woken = new Promise<void>((resolve) => {
    wake = resolve;
  });
  const stalled = createExecutor({
    db,
    owner: "executor-1",
    businessPackage,
    model: createScriptedModel([{ toolCalls: [{ name: "book_room", arguments: booking }] }]),
    leaseSeconds: 1,
    heartbeatIntervalMs: 60_000,
    async onFaultPoint(point) {
      if (point.name === "after_prepared") {
        frozen();
        await woken;
      }
    },
  });
  const stalledTurn = stalled.runOnce();
  await reachedFaultPoint;

  await sweepUntilExpired(db, taskId);
  await runTurnWith(businessPackage, [{ content: "Booked." }], { owner: "executor-2" });
  wake();

  expect(await stalledTurn).toEqual({ taskId, result: "lease_lost" });
  expect(sent.map((write) => write.operation)).toEqual(["hold_room", "issue_voucher"]);
  expect((await listWriteIntents(db, taskId)).map((intent) => intent.state)).toEqual([
    "CONFIRMED",
    "CONFIRMED",
  ]);
});

test.each(["hold_room", "issue_voucher"])(
  "an instance stalled after marking %s SENT wakes after the takeover: the request it built goes out with its old deadline, is refused, and its next checkpoint is fenced off",
  async (stalledOperation) => {
    const { sent, businessPackage } = bookingService({
      delivery: (operation, n) => (operation === stalledOperation && n === 2 ? "late" : "answer"),
    });
    const taskId = await confirmedTask(businessPackage, booking, { retryPolicy: quickRetries });
    let frozen!: () => void;
    let wake!: () => void;
    const reachedFaultPoint = new Promise<void>((resolve) => {
      frozen = resolve;
    });
    const woken = new Promise<void>((resolve) => {
      wake = resolve;
    });
    const stalledExecutor = createExecutor({
      db,
      owner: "executor-1",
      businessPackage,
      model: createScriptedModel([{ toolCalls: [{ name: "book_room", arguments: booking }] }]),
      leaseSeconds: 1,
      heartbeatIntervalMs: 60_000,
      writeDeadlineMs: 50,
      async onFaultPoint(point) {
        if (point.name === "after_sent" && point.operation === stalledOperation) {
          frozen();
          await woken;
        }
      },
    });
    const stalledTurn = stalledExecutor.runOnce();
    await reachedFaultPoint;
    const stalledDeadline = (await listWriteIntents(db, taskId)).find(
      (intent) => intent.operation === stalledOperation,
    )?.deadline;

    await sweepUntilExpired(db, taskId);
    await runTurnWith(businessPackage, [{ content: "Booked." }], {
      owner: "executor-2",
      writeDeadlineMs: 50,
      verificationMarginMs: 10,
    });
    wake();

    expect(await stalledTurn).toEqual({ taskId, result: "lease_lost" });
    const ofStalled = sent.filter((write) => write.operation === stalledOperation);
    expect(ofStalled.map((write) => write.deadline)).toEqual([expect.any(Date), stalledDeadline]);
    expect(sent.map((write) => write.operation)).toEqual([
      "hold_room",
      "issue_voucher",
      stalledOperation,
    ]);
    const events = await listLeaseEvents(db, taskId);
    const stalledLease = events.findLast(
      (event) => event.kind === "claimed" && event.owner === "executor-1",
    )?.version;
    expect(events.filter((event) => event.kind === "fenced")).toMatchObject([
      { owner: "executor-1", version: stalledLease },
    ]);
    expect((await listWriteIntents(db, taskId)).map((intent) => intent.state)).toEqual([
      "CONFIRMED",
      "CONFIRMED",
    ]);
  },
);

const bookRoom = (parameters: unknown = booking) => ({
  toolCalls: [{ name: "book_room", arguments: parameters }],
});

async function reconfirm(
  businessPackage: BusinessPackage,
  taskId: string,
  parameters: unknown,
): Promise<void> {
  await runTurnWith(businessPackage, [{ toolCalls: [requestConfirmation(parameters)] }]);
  await postCustomerMessage(db, taskId, "yes", { confirms: await requestedConfirmation(taskId) });
}

async function droppedAfterConfirmedWrite(
  businessPackage: BusinessPackage,
  operation: string,
  settings?: RunSettingsInput,
): Promise<string> {
  const taskId = await confirmedTask(businessPackage, booking, settings);
  const crash = new Error(`executor dropped after ${operation}`);
  await expect(
    runTurnWith(businessPackage, [bookRoom()], {
      ...shortLease,
      onFaultPoint(point) {
        if (point.name === "after_write_confirmed" && point.operation === operation) {
          throw crash;
        }
      },
    }),
  ).rejects.toThrow(crash);
  await sweepUntilExpired(db, taskId);
  return taskId;
}

function writtenBooking(sent: readonly SentWrite[]) {
  const idOf = (operation: string) =>
    sent.find((write) => write.operation === operation)?.operationId.slice(0, 8);
  return {
    hold_room: { holdId: `H-${idOf("hold_room")}` },
    issue_voucher: { voucherId: `V-${idOf("issue_voucher")}` },
  };
}

test.each([
  ["the same parameters", booking, "answer"],
  ["the same parameters, the first write having been found by verification", booking, "lose"],
  ["other parameters", { ...booking, nights: 3 }, "answer"],
] as const)(
  "a booking the customer confirms again after it was fully written is refused with the results it already has: %s",
  async (_case, again, firstDelivery) => {
    const { sent, businessPackage } = bookingService({
      delivery: (operation) => (operation === "hold_room" ? firstDelivery : "answer"),
    });
    const taskId = await confirmedTask(businessPackage, booking);
    await runTurnWith(businessPackage, [bookRoom(), { content: "Booked." }], {
      writeDeadlineMs: 50,
      verificationMarginMs: 10,
    });
    const written = await listWriteIntents(db, taskId);
    await postCustomerMessage(db, taskId, "book it once more");
    await reconfirm(businessPackage, taskId, again);

    const { model, outcome } = await runTurnWith(businessPackage, [
      bookRoom(again),
      { content: "R7 is already booked." },
    ]);

    expect(outcome).toEqual({ taskId, result: "waiting_user" });
    expect(lastToolResult(model.requests[1])).toEqual({
      error: {
        code: "WRITE_ALREADY_DONE",
        message: expect.stringContaining("另开会话"),
        result: writtenBooking(sent),
      },
    });
    expect(sent.map((write) => write.operation)).toEqual(["hold_room", "issue_voucher"]);
    expect(await listWriteIntents(db, taskId)).toEqual(written);
  },
);

test("calling the tool again under the same confirmation gives the same result, in that turn and in a later one", async () => {
  const { sent, businessPackage } = bookingService();
  const taskId = await confirmedTask(businessPackage, booking);
  const first = await runTurnWith(businessPackage, [
    bookRoom(),
    bookRoom(),
    { content: "Booked." },
  ]);
  await postCustomerMessage(db, taskId, "did it go through?");

  const later = await runTurnWith(businessPackage, [bookRoom(), { content: "Yes." }]);

  for (const request of [
    first.model.requests[1],
    first.model.requests[2],
    later.model.requests[1],
  ]) {
    expect(lastToolResult(request)).toEqual(writtenBooking(sent));
  }
  expect(sent.map((write) => write.operation)).toEqual(["hold_room", "issue_voucher"]);
});

test.each(["call_checkpoint", "turn_rerun"] as const)(
  "under %s, a peer taking over after every write took effect but before the call was logged reuses their results",
  async (arm) => {
    const { sent, businessPackage } = bookingService();
    const taskId = await droppedAfterConfirmedWrite(businessPackage, "issue_voucher", { arm });

    const { model, outcome } = await runTurnWith(
      businessPackage,
      [...(arm === "turn_rerun" ? [bookRoom()] : []), { content: "Booked." }],
      { owner: "executor-2" },
    );

    expect(outcome).toEqual({ taskId, result: "waiting_user" });
    expect(lastToolResult(model.requests.at(-1))).toEqual(writtenBooking(sent));
    expect(sent.map((write) => write.operation)).toEqual(["hold_room", "issue_voucher"]);
  },
);

test("a half-written booking is not passed off as done for other parameters", async () => {
  const { sent, businessPackage } = bookingService();
  const taskId = await droppedAfterConfirmedWrite(businessPackage, "hold_room");
  await database.pool.query("UPDATE confirmations SET status = 'INVALIDATED' WHERE task_id = $1", [
    taskId,
  ]);
  const changed = { ...booking, nights: 3 };
  await reconfirm(businessPackage, taskId, changed);

  const { model } = await runTurnWith(businessPackage, [
    bookRoom(changed),
    { content: "R7 is already held for two nights." },
  ]);

  expect(lastToolResult(model.requests[1])).toMatchObject({
    error: { code: "WRITE_ALREADY_DONE", operation: "hold_room" },
  });
  expect(sent.map((write) => write.operation)).toEqual(["hold_room"]);
  expect(await listWriteIntents(db, taskId)).toMatchObject([
    { operation: "hold_room", state: "CONFIRMED", parameters: { nights: 2 } },
  ]);
});
