import { afterAll, beforeAll, expect, test } from "vitest";
import {
  type BusinessPackage,
  createExecutor,
  createRun,
  createScriptedModel,
  createTask,
  type ExecutionDb,
  type ExecutorOptions,
  type FaultPoint,
  getHandoff,
  getTask,
  type HandoffSituation,
  listLeaseEvents,
  listUserVisibleMessages,
  postCustomerMessage,
  type RunConfigInput,
  readStepLog,
  type ScriptedStep,
} from "./index.ts";
import {
  type BookingServiceOptions,
  bookingService,
  type Delivery,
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

const scripted = { kind: "scripted" as const, turns: [] };
const booking = { roomId: "R7", nights: 2 };
const book = { toolCalls: [{ name: "book_room", arguments: booking }] };
const shortLease = { leaseSeconds: 0.5, heartbeatIntervalMs: 100 };
const quickDeadline = { writeDeadlineMs: 100, verificationMarginMs: 100 };

const lostHold = (operation: string, n: number): Delivery =>
  operation === "hold_room" && n === 1 ? "lose" : "answer";

function bookingWithHook(options: BookingServiceOptions = {}) {
  const situations: HandoffSituation[] = [];
  const service = bookingService(options);
  const businessPackage: BusinessPackage = {
    ...service.businessPackage,
    suggestNextStep(situation) {
      situations.push(situation);
      const states = situation.writeIntents.map((intent) => `${intent.operation}=${intent.state}`);
      return `follow up ${situation.reason}: ${states.join(", ") || "nothing written"}`;
    },
  };
  return { ...service, businessPackage, situations };
}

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

async function confirmedTask(
  businessPackage: BusinessPackage,
  runConfig: Omit<RunConfigInput, "model" | "arm"> = {},
): Promise<string> {
  const run = await createRun(db, {
    scenario: "booking",
    config: { ...runConfig, model: scripted, arm: "handoff_on_failure" },
  });
  const task = await createTask(db, { customerId: "C1", runId: run.id });
  await postCustomerMessage(db, task.id, "book R7 for two nights");
  await runTurnWith(businessPackage, [
    {
      toolCalls: [
        {
          name: "request_confirmation",
          arguments: { tool: "book_room", parameters: booking, message: "Book R7?" },
        },
      ],
    },
  ]);
  const request = (await listUserVisibleMessages(db, task.id)).at(-1);
  if (request?.payload?.kind !== "confirmation_request") {
    throw new Error("No confirmation was requested");
  }
  await postCustomerMessage(db, task.id, "yes", { confirms: request.seq });
  return task.id;
}

test("a write whose response was lost is verified once its deadline and the margin have passed, then the task is handed off with what took effect, without another model call or write", async () => {
  const service = bookingWithHook({ delivery: lostHold });
  const taskId = await confirmedTask(service.businessPackage);

  const { model, outcome } = await runTurnWith(
    service.businessPackage,
    [book, { content: "Booked." }],
    quickDeadline,
  );

  expect(outcome).toEqual({ taskId, result: "handed_off" });
  expect(model.requests).toHaveLength(1);
  const [hold] = service.sent;
  expect(service.sent.map((write) => write.operation)).toEqual(["hold_room"]);
  expect(service.verifications).toMatchObject([{ operationId: hold?.operationId }]);
  expect(service.verifications[0]?.at.getTime()).toBeGreaterThanOrEqual(
    (hold?.deadline.getTime() ?? Infinity) + 100,
  );
  expect(await getTask(db, taskId)).toMatchObject({
    state: "HANDED_OFF",
    handoffReason: "WRITE_OUTCOME_UNKNOWN",
    owner: null,
  });
  const holdIntent = {
    tool: "book_room",
    operation: "hold_room",
    operationId: hold?.operationId,
    state: "VERIFIED_DONE",
    parameters: { customerId: "C1", ...booking },
    result: { holdId: `H-${hold?.operationId.slice(0, 8)}` },
    error: null,
    verification: "done",
    tookEffect: true,
  };
  expect(service.situations).toEqual([
    { reason: "WRITE_OUTCOME_UNKNOWN", writeIntents: [holdIntent] },
  ]);
  expect(await getHandoff(db, taskId)).toEqual({
    taskId,
    info: {
      reason: "WRITE_OUTCOME_UNKNOWN",
      trigger: "WRITE_OUTCOME_UNKNOWN",
      customerRequest: {
        messages: ["book R7 for two nights", "yes"],
        confirmed: { tool: "book_room", parameters: booking },
      },
      writeIntents: [holdIntent],
      lastAgentMessage: "Book R7?",
      nextStep: "follow up WRITE_OUTCOME_UNKNOWN: hold_room=VERIFIED_DONE",
    },
    summary: expect.stringContaining("follow up WRITE_OUTCOME_UNKNOWN: hold_room=VERIFIED_DONE"),
    createdAt: expect.any(Date),
  });
  expect((await readStepLog(db, taskId)).at(-1)).toMatchObject({
    kind: "tool",
    input: { name: "book_room" },
    output: { error: { code: "WRITE_OUTCOME_UNKNOWN", operation: "hold_room" } },
  });
});

function droppingAt(name: FaultPoint["name"], target?: string) {
  const crash = new Error(`executor dropped at ${name}`);
  return {
    crash,
    onFaultPoint(point: FaultPoint) {
      const at = "operation" in point ? point.operation : "tool" in point ? point.tool : undefined;
      if (point.name === name && (target === undefined || at === target)) {
        throw crash;
      }
    },
  };
}

test("a peer taking over from an executor that died between the two writes hands the task off at once, telling what was written, without calling the model", async () => {
  const service = bookingWithHook();
  const taskId = await confirmedTask(service.businessPackage);
  const dropped = droppingAt("after_write_confirmed", "hold_room");
  await expect(
    runTurnWith(service.businessPackage, [book], {
      ...shortLease,
      onFaultPoint: dropped.onFaultPoint,
    }),
  ).rejects.toThrow(dropped.crash);
  await sweepUntilExpired(db, taskId);

  const { model, outcome } = await runTurnWith(service.businessPackage, [{ content: "Booked." }], {
    owner: "executor-2",
  });

  expect(outcome).toEqual({ taskId, result: "handed_off" });
  expect(model.requests).toEqual([]);
  expect(service.sent.map((write) => write.operation)).toEqual(["hold_room"]);
  expect(service.verifications).toEqual([]);
  expect(await getTask(db, taskId)).toMatchObject({
    state: "HANDED_OFF",
    handoffReason: "LEASE_EXPIRED",
    owner: null,
  });
  expect((await listLeaseEvents(db, taskId)).map((event) => event.kind).slice(-3)).toEqual([
    "expired",
    "claimed",
    "rebuilt",
  ]);
  const handoff = await getHandoff(db, taskId);
  expect(handoff?.info).toMatchObject({
    reason: "LEASE_EXPIRED",
    trigger: "LEASE_EXPIRED",
    writeIntents: [
      { operation: "hold_room", state: "CONFIRMED", verification: null, tookEffect: true },
    ],
    lastAgentMessage: "Book R7?",
    nextStep: "follow up LEASE_EXPIRED: hold_room=CONFIRMED",
  });
  expect(handoff?.summary).toContain("LEASE_EXPIRED");
});

test("a peer taking over a write left without an answer verifies it only once its deadline and the margin have passed, then hands the task off with the verified result", async () => {
  const service = bookingWithHook({ delivery: lostHold });
  const taskId = await confirmedTask(service.businessPackage);
  const dropped = droppingAt("after_unknown");
  await expect(
    runTurnWith(service.businessPackage, [book], {
      ...shortLease,
      ...quickDeadline,
      onFaultPoint: dropped.onFaultPoint,
    }),
  ).rejects.toThrow(dropped.crash);
  await sweepUntilExpired(db, taskId);

  const { model, outcome } = await runTurnWith(service.businessPackage, [{ content: "Booked." }], {
    ...quickDeadline,
    owner: "executor-2",
  });

  expect(outcome).toEqual({ taskId, result: "handed_off" });
  expect(model.requests).toEqual([]);
  const [hold] = service.sent;
  expect(service.sent.map((write) => write.operation)).toEqual(["hold_room"]);
  expect(service.verifications).toMatchObject([{ operationId: hold?.operationId }]);
  expect(service.verifications[0]?.at.getTime()).toBeGreaterThanOrEqual(
    (hold?.deadline.getTime() ?? Infinity) + 100,
  );
  expect((await getHandoff(db, taskId))?.info).toMatchObject({
    reason: "LEASE_EXPIRED",
    writeIntents: [
      {
        operation: "hold_room",
        state: "VERIFIED_DONE",
        verification: "done",
        tookEffect: true,
        result: { holdId: `H-${hold?.operationId.slice(0, 8)}` },
      },
    ],
  });
});

const cannotTellQuickly = {
  writeDeadlineMs: 0,
  verificationMarginMs: 0,
  verificationRetryDelaysMs: [10],
};

test("when verification cannot tell, the task is handed off with the write marked as unknown, keeping the failure that set it off", async () => {
  const service = bookingWithHook({ delivery: lostHold, cannotTell: () => true });
  const taskId = await confirmedTask(service.businessPackage);

  const { outcome } = await runTurnWith(service.businessPackage, [book], cannotTellQuickly);

  expect(outcome).toEqual({ taskId, result: "handed_off" });
  const handoff = await getHandoff(db, taskId);
  expect(handoff?.info).toMatchObject({
    reason: "VERIFICATION_INCONCLUSIVE",
    trigger: "WRITE_OUTCOME_UNKNOWN",
    writeIntents: [
      { operation: "hold_room", state: "HANDOFF", verification: "inconclusive", tookEffect: null },
    ],
  });
  expect(handoff?.summary).toContain("故障触发：WRITE_OUTCOME_UNKNOWN");
});

test.each(["unavailable", "hang"] as const)(
  "when verification goes unanswered (%s), the task is handed off without waiting for the business service",
  async (fault) => {
    const service = bookingWithHook({ delivery: lostHold, verificationFault: () => fault });
    const taskId = await confirmedTask(service.businessPackage, {
      retryPolicy: { requestTimeoutMs: 50 },
    });

    const { outcome } = await runTurnWith(service.businessPackage, [book], cannotTellQuickly);

    expect(outcome).toEqual({ taskId, result: "handed_off" });
    expect(service.verifications).toHaveLength(2);
    expect((await getHandoff(db, taskId))?.info).toMatchObject({
      reason: "VERIFICATION_INCONCLUSIVE",
      trigger: "WRITE_OUTCOME_UNKNOWN",
      writeIntents: [{ operation: "hold_room", state: "HANDOFF", tookEffect: null }],
    });
  },
);

test("when a peer's verification cannot tell, the handoff keeps the lease expiry that set it off", async () => {
  const service = bookingWithHook({ delivery: lostHold, cannotTell: () => true });
  const taskId = await confirmedTask(service.businessPackage);
  const dropped = droppingAt("after_unknown");
  await expect(
    runTurnWith(service.businessPackage, [book], {
      ...shortLease,
      ...cannotTellQuickly,
      onFaultPoint: dropped.onFaultPoint,
    }),
  ).rejects.toThrow(dropped.crash);
  await sweepUntilExpired(db, taskId);

  const { outcome } = await runTurnWith(service.businessPackage, [], {
    ...cannotTellQuickly,
    owner: "executor-2",
  });

  expect(outcome).toEqual({ taskId, result: "handed_off" });
  expect((await getHandoff(db, taskId))?.info).toMatchObject({
    reason: "VERIFICATION_INCONCLUSIVE",
    trigger: "LEASE_EXPIRED",
  });
});

test("a handoff hook that throws does not keep the task from a human: the kernel's own suggestion stands in", async () => {
  const service = bookingWithHook();
  const businessPackage: BusinessPackage = {
    ...service.businessPackage,
    suggestNextStep() {
      throw new Error("the hook could not read a write result");
    },
  };
  const taskId = await confirmedTask(businessPackage);
  const dropped = droppingAt("after_write_confirmed", "hold_room");
  await expect(
    runTurnWith(businessPackage, [book], { ...shortLease, onFaultPoint: dropped.onFaultPoint }),
  ).rejects.toThrow(dropped.crash);
  await sweepUntilExpired(db, taskId);

  const { outcome } = await runTurnWith(businessPackage, [], { owner: "executor-2" });

  expect(outcome).toEqual({ taskId, result: "handed_off" });
  expect(await getTask(db, taskId)).toMatchObject({ state: "HANDED_OFF" });
  expect((await getHandoff(db, taskId))?.info.nextStep).toBe(
    "先在业务系统中逐一核对上列写入意图是否已生效，再接着处理顾客的诉求",
  );
});

test("once the business service has turned a write away through every attempt of the retry policy, the task is handed off instead of failing like a crash", async () => {
  const service = bookingWithHook({ unavailable: { hold_room: 2 } });
  const taskId = await confirmedTask(service.businessPackage, {
    retryPolicy: { maxAttempts: 2, initialBackoffMs: 10 },
  });

  const { model, outcome } = await runTurnWith(service.businessPackage, [
    book,
    { content: "Booked." },
  ]);

  expect(outcome).toEqual({ taskId, result: "handed_off" });
  expect(model.requests).toHaveLength(1);
  expect(service.sent.map((write) => write.operation)).toEqual(["hold_room", "hold_room"]);
  expect(await getTask(db, taskId)).toMatchObject({
    state: "HANDED_OFF",
    handoffReason: "RETRIES_EXHAUSTED",
  });
  expect((await getHandoff(db, taskId))?.info).toMatchObject({
    reason: "RETRIES_EXHAUSTED",
    trigger: "RETRIES_EXHAUSTED",
    writeIntents: [
      { operation: "hold_room", state: "PREPARED", verification: null, tookEffect: false },
    ],
    nextStep: "follow up RETRIES_EXHAUSTED: hold_room=PREPARED",
  });
  expect((await readStepLog(db, taskId)).at(-1)).toMatchObject({
    kind: "tool",
    input: { name: "book_room" },
    output: { error: { code: "RETRIES_EXHAUSTED" } },
  });
});
