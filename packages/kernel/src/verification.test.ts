import { logicalTime, startLogicalClock } from "@reckon/shared";
import { afterAll, beforeAll, expect, onTestFinished, test } from "vitest";
import {
  type BusinessPackage,
  createExecutor,
  createRun,
  createScriptedModel,
  createTask,
  createWatchdog,
  defaultRetryPolicy,
  type ExecutionDb,
  type ExecutorOptions,
  type FaultPoint,
  getHandoff,
  getTask,
  listLeaseEvents,
  listUserVisibleMessages,
  listWriteIntents,
  postCustomerMessage,
  readStepLog,
  type ScriptedStep,
  wakeDueTasks,
} from "./index.ts";
import {
  bookingService,
  type Delivery,
  type ExecutionTestDatabase,
  lastToolResult,
  type RunSettingsInput,
  startExecutionTestDatabase,
  sweepUntilExpired,
  type VerificationFault,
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
  runConfig?: RunSettingsInput,
): Promise<string> {
  const run =
    runConfig === undefined
      ? undefined
      : await createRun(db, { scenario: "booking", config: { model: scripted, ...runConfig } });
  const task = await createTask(db, {
    customerId: "C1",
    ...(run === undefined ? {} : { runId: run.id }),
  });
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

test("a write whose response was lost is verified only after its deadline and the margin, holding the lease meanwhile, and its result is reused", async () => {
  const service = bookingService({
    delivery: (operation, n) => (operation === "hold_room" && n === 1 ? "lose" : "answer"),
  });
  const taskId = await confirmedTask(service.businessPackage);
  const watchdog = createWatchdog({ db, scanIntervalMs: 20 });
  watchdog.start();
  onTestFinished(() => watchdog.stop());

  const { model, outcome } = await runTurnWith(
    service.businessPackage,
    [book, { content: "Booked." }],
    { ...shortLease, writeDeadlineMs: 600, verificationMarginMs: 300 },
  );

  expect(outcome).toEqual({ taskId, result: "waiting_user" });
  const [hold, voucher] = service.sent;
  expect(service.sent.map((write) => write.operation)).toEqual(["hold_room", "issue_voucher"]);
  expect(service.verifications).toEqual([
    { operation: "hold_room", operationId: hold?.operationId, at: expect.any(Date) },
  ]);
  const verifiedAt = service.verifications[0]?.at.getTime() ?? 0;
  expect(verifiedAt).toBeGreaterThanOrEqual((hold?.deadline.getTime() ?? Infinity) + 300);
  expect((await listLeaseEvents(db, taskId)).map((event) => event.kind)).not.toContain("expired");
  const holdId = `H-${hold?.operationId.slice(0, 8)}`;
  expect(await listWriteIntents(db, taskId)).toMatchObject([
    { operation: "hold_room", state: "VERIFIED_DONE", result: { holdId } },
    { operation: "issue_voucher", state: "CONFIRMED" },
  ]);
  expect(voucher?.parameters).toEqual({ holdId });
  expect(lastToolResult(model.requests[1])).toEqual({
    hold_room: { holdId },
    issue_voucher: { voucherId: `V-${voucher?.operationId.slice(0, 8)}` },
  });
});

test("under a sped-up business clock a write still gets its deadline and margin in real time before it is verified", async () => {
  const clock = startLogicalClock(60);
  const service = bookingService({
    delivery: (operation, n) => (operation === "hold_room" && n === 1 ? "lose" : "answer"),
  });
  const taskId = await confirmedTask(service.businessPackage, { clock });
  const sentFrom = new Date();

  await runTurnWith(service.businessPackage, [book, { content: "Booked." }], {
    writeDeadlineMs: 200,
    verificationMarginMs: 100,
  });

  const [hold] = service.sent;
  const verifiedAt = service.verifications[0]?.at ?? new Date(0);
  expect(hold?.deadline.getTime()).toBeGreaterThanOrEqual(
    logicalTime(clock, sentFrom).getTime() + 200 * 60,
  );
  expect(verifiedAt.getTime() - sentFrom.getTime()).toBeGreaterThanOrEqual(300 - timerSlackMs);
  expect((await listWriteIntents(db, taskId)).map((intent) => intent.state)).toEqual([
    "VERIFIED_DONE",
    "CONFIRMED",
  ]);
});

const timerSlackMs = 2;

test("a write that timed out and is verified absent goes out again under its original operation ID and parameters", async () => {
  const service = bookingService({
    delivery: (operation, n) => (operation === "hold_room" && n === 1 ? "hang" : "answer"),
  });
  const taskId = await confirmedTask(service.businessPackage, {
    retryPolicy: { ...defaultRetryPolicy, requestTimeoutMs: 50 },
  });

  const { outcome } = await runTurnWith(service.businessPackage, [book, { content: "Booked." }], {
    writeDeadlineMs: 100,
    verificationMarginMs: 50,
  });

  expect(outcome).toEqual({ taskId, result: "waiting_user" });
  const [first, again] = service.sent;
  expect(service.sent.map((write) => write.operation)).toEqual([
    "hold_room",
    "hold_room",
    "issue_voucher",
  ]);
  expect(again).toMatchObject({ operationId: first?.operationId, parameters: first?.parameters });
  expect(again?.deadline.getTime()).toBeGreaterThan(first?.deadline.getTime() ?? Infinity);
  expect(service.verifications).toMatchObject([
    { operation: "hold_room", operationId: first?.operationId },
  ]);
  expect((await listWriteIntents(db, taskId)).map((intent) => intent.state)).toEqual([
    "CONFIRMED",
    "CONFIRMED",
  ]);
});

const mismatch = {
  code: "IDEMPOTENCY_KEY_PARAMETER_MISMATCH",
  message: "This idempotency key was used with different parameters",
};

const lostHold = (operation: string, n: number): Delivery =>
  operation === "hold_room" && n === 1 ? "lose" : "answer";

const quickVerification = {
  writeDeadlineMs: 0,
  verificationMarginMs: 0,
  verificationRetryDelaysMs: [100, 100],
};

test("verification that cannot tell is asked again after a pause, and its later answer counts", async () => {
  const service = bookingService({
    delivery: lostHold,
    cannotTell: (operation, n) => operation === "hold_room" && n === 1,
  });
  const taskId = await confirmedTask(service.businessPackage);

  const { outcome } = await runTurnWith(
    service.businessPackage,
    [book, { content: "Booked." }],
    quickVerification,
  );

  expect(outcome).toEqual({ taskId, result: "waiting_user" });
  const [cannotTell, answered] = service.verifications;
  expect(service.verifications).toHaveLength(2);
  expect(
    (answered?.at.getTime() ?? 0) - (cannotTell?.at.getTime() ?? Infinity),
  ).toBeGreaterThanOrEqual(90);
  expect(service.sent.map((write) => write.operation)).toEqual(["hold_room", "issue_voucher"]);
  expect((await listWriteIntents(db, taskId)).map((intent) => intent.state)).toEqual([
    "VERIFIED_DONE",
    "CONFIRMED",
  ]);
});

test("verification that still cannot tell after its retries hands the task off, without another model call or write", async () => {
  const service = bookingService({ delivery: lostHold, cannotTell: () => true });
  const taskId = await confirmedTask(service.businessPackage);

  const { model, outcome } = await runTurnWith(
    service.businessPackage,
    [book, { content: "Booked." }],
    quickVerification,
  );

  expect(outcome).toEqual({ taskId, result: "handed_off" });
  expect(service.verifications).toHaveLength(3);
  expect(service.sent.map((write) => write.operation)).toEqual(["hold_room"]);
  expect(model.requests).toHaveLength(1);
  expect(await getTask(db, taskId)).toMatchObject({
    state: "HANDED_OFF",
    handoffReason: "VERIFICATION_INCONCLUSIVE",
    owner: null,
    leaseUntil: null,
  });
  expect(await listWriteIntents(db, taskId)).toMatchObject([
    { operation: "hold_room", state: "HANDOFF", error: { code: "VERIFICATION_INCONCLUSIVE" } },
  ]);
});

test("a write refused because its operation ID was used with other parameters hands the task off", async () => {
  const service = bookingService({
    delivery: (operation) => (operation === "hold_room" ? "mismatch" : "answer"),
  });
  const taskId = await confirmedTask(service.businessPackage);

  const { model, outcome } = await runTurnWith(service.businessPackage, [
    book,
    { content: "Booked." },
  ]);

  expect(outcome).toEqual({ taskId, result: "handed_off" });
  expect(model.requests).toHaveLength(1);
  expect(service.sent.map((write) => write.operation)).toEqual(["hold_room"]);
  expect(service.verifications).toEqual([]);
  expect(await getTask(db, taskId)).toMatchObject({
    state: "HANDED_OFF",
    handoffReason: "IDEMPOTENCY_KEY_PARAMETER_MISMATCH",
    owner: null,
  });
  expect(await listWriteIntents(db, taskId)).toMatchObject([
    { operation: "hold_room", state: "HANDOFF", error: mismatch },
  ]);
  expect((await readStepLog(db, taskId)).at(-1)).toMatchObject({
    kind: "tool",
    input: { name: "book_room" },
    output: { error: { ...mismatch, operation: "hold_room" } },
  });
});

function droppingAt(name: FaultPoint["name"]) {
  const crash = new Error(`executor dropped at ${name}`);
  return {
    crash,
    onFaultPoint(point: FaultPoint) {
      if (point.name === name) {
        throw crash;
      }
    },
  };
}

const quickDeadline = { writeDeadlineMs: 100, verificationMarginMs: 100 };

test("a peer verifies the write its dropped predecessor got no answer for, between rebuilding and resuming, then goes on", async () => {
  const kindsAtVerification: string[][] = [];
  let taskId = "";
  const service = bookingService({
    delivery: lostHold,
    async onVerify() {
      kindsAtVerification.push((await listLeaseEvents(db, taskId)).map((event) => event.kind));
    },
  });
  taskId = await confirmedTask(service.businessPackage);
  const dropped = droppingAt("after_unknown");
  await expect(
    runTurnWith(service.businessPackage, [book], {
      ...shortLease,
      ...quickDeadline,
      onFaultPoint: dropped.onFaultPoint,
    }),
  ).rejects.toThrow(dropped.crash);
  expect(await listWriteIntents(db, taskId)).toMatchObject([{ state: "UNKNOWN" }]);
  await sweepUntilExpired(db, taskId);

  const { model, outcome } = await runTurnWith(service.businessPackage, [{ content: "Booked." }], {
    ...quickDeadline,
    owner: "executor-2",
  });

  expect(outcome).toEqual({ taskId, result: "waiting_user" });
  expect(kindsAtVerification).toHaveLength(1);
  expect(kindsAtVerification[0]?.slice(-3)).toEqual(["expired", "claimed", "rebuilt"]);
  expect((await listLeaseEvents(db, taskId)).at(-1)).toMatchObject({ kind: "resumed" });
  expect(service.sent.map((write) => write.operation)).toEqual(["hold_room", "issue_voucher"]);
  const holdId = `H-${service.sent[0]?.operationId.slice(0, 8)}`;
  expect(await listWriteIntents(db, taskId)).toMatchObject([
    { operation: "hold_room", state: "VERIFIED_DONE", result: { holdId } },
    { operation: "issue_voucher", state: "CONFIRMED" },
  ]);
  expect(model.requests).toHaveLength(1);
  expect(lastToolResult(model.requests[0])).toMatchObject({ hold_room: { holdId } });
});

test("a write left SENT by a turn that failed mid-send is verified by the peer that takes over", async () => {
  const service = bookingService({
    delivery: (operation, n) => (operation === "hold_room" && n === 1 ? "fail" : "answer"),
  });
  const taskId = await confirmedTask(service.businessPackage);
  await expect(
    runTurnWith(service.businessPackage, [book], { ...shortLease, ...quickDeadline }),
  ).rejects.toThrow("nobody classified");
  expect(await listWriteIntents(db, taskId)).toMatchObject([{ state: "SENT" }]);
  await sweepUntilExpired(db, taskId);

  const { outcome } = await runTurnWith(service.businessPackage, [{ content: "Booked." }], {
    ...quickDeadline,
    owner: "executor-2",
  });

  expect(outcome).toEqual({ taskId, result: "waiting_user" });
  expect(service.verifications).toMatchObject([{ operation: "hold_room" }]);
  expect(service.sent.map((write) => write.operation)).toEqual(["hold_room", "issue_voucher"]);
  expect((await listWriteIntents(db, taskId)).map((intent) => intent.state)).toEqual([
    "VERIFIED_DONE",
    "CONFIRMED",
  ]);
});

test("a peer whose verification cannot tell hands the task off instead of resuming it", async () => {
  const service = bookingService({ delivery: lostHold, cannotTell: () => true });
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
    ...quickVerification,
    owner: "executor-2",
  });

  expect(outcome).toEqual({ taskId, result: "handed_off" });
  expect(model.requests).toEqual([]);
  expect(service.verifications).toHaveLength(3);
  expect(service.sent.map((write) => write.operation)).toEqual(["hold_room"]);
  expect(await getTask(db, taskId)).toMatchObject({
    state: "HANDED_OFF",
    handoffReason: "VERIFICATION_INCONCLUSIVE",
    owner: null,
  });
  expect((await listLeaseEvents(db, taskId)).map((event) => event.kind)).not.toContain("resumed");
  expect(await listWriteIntents(db, taskId)).toMatchObject([
    { state: "HANDOFF", error: { code: "VERIFICATION_INCONCLUSIVE" } },
  ]);
});

test("under turn_rerun the peer verifies the unanswered write before the turn starts over, and the rerun reuses it", async () => {
  let taskId = "";
  let lastEventAtVerification: string | undefined;
  const service = bookingService({
    delivery: lostHold,
    async onVerify() {
      lastEventAtVerification = (await listLeaseEvents(db, taskId)).at(-1)?.kind;
    },
  });
  taskId = await confirmedTask(service.businessPackage, { arm: "turn_rerun" });
  const dropped = droppingAt("after_unknown");
  await expect(
    runTurnWith(service.businessPackage, [book], {
      ...shortLease,
      ...quickDeadline,
      onFaultPoint: dropped.onFaultPoint,
    }),
  ).rejects.toThrow(dropped.crash);
  await sweepUntilExpired(db, taskId);

  const { model, outcome } = await runTurnWith(
    service.businessPackage,
    [book, { content: "Booked." }],
    { ...quickDeadline, owner: "executor-2" },
  );

  expect(outcome).toEqual({ taskId, result: "waiting_user" });
  expect(service.verifications).toMatchObject([{ operation: "hold_room" }]);
  expect(lastEventAtVerification).toBe("rebuilt");
  expect(model.requests).toHaveLength(2);
  expect(model.requests[0]?.messages.at(-1)).toMatchObject({ role: "user" });
  expect(service.sent.map((write) => write.operation)).toEqual(["hold_room", "issue_voucher"]);
  expect((await listWriteIntents(db, taskId)).map((intent) => intent.state)).toEqual([
    "VERIFIED_DONE",
    "CONFIRMED",
  ]);
});

const longDeadline = { writeDeadlineMs: 60_000, verificationMarginMs: 2000 };

test("the no_verify arm sends a write whose response was lost again at once, under its original operation ID, without asking", async () => {
  const service = bookingService({ delivery: lostHold });
  const taskId = await confirmedTask(service.businessPackage, { arm: "no_verify" });

  const { outcome } = await runTurnWith(
    service.businessPackage,
    [book, { content: "Booked." }],
    longDeadline,
  );

  expect(outcome).toEqual({ taskId, result: "waiting_user" });
  expect(service.verifications).toEqual([]);
  const [first, again] = service.sent;
  expect(service.sent.map((write) => write.operation)).toEqual([
    "hold_room",
    "hold_room",
    "issue_voucher",
  ]);
  expect(again).toMatchObject({ operationId: first?.operationId, parameters: first?.parameters });
  expect(await listWriteIntents(db, taskId)).toMatchObject([
    {
      operation: "hold_room",
      state: "CONFIRMED",
      result: { holdId: `H-${first?.operationId.slice(0, 8)}` },
    },
    { operation: "issue_voucher", state: "CONFIRMED" },
  ]);
});

test("in the no_verify arm, the peer that takes over sends the write again instead of verifying it", async () => {
  const service = bookingService({ delivery: lostHold });
  const taskId = await confirmedTask(service.businessPackage, { arm: "no_verify" });
  const dropped = droppingAt("after_unknown");
  await expect(
    runTurnWith(service.businessPackage, [book], {
      ...shortLease,
      ...longDeadline,
      onFaultPoint: dropped.onFaultPoint,
    }),
  ).rejects.toThrow(dropped.crash);
  await sweepUntilExpired(db, taskId);

  const { outcome } = await runTurnWith(service.businessPackage, [{ content: "Booked." }], {
    ...longDeadline,
    owner: "executor-2",
  });

  expect(outcome).toEqual({ taskId, result: "waiting_user" });
  expect(service.verifications).toEqual([]);
  expect(service.sent.map((write) => write.operation)).toEqual([
    "hold_room",
    "hold_room",
    "issue_voucher",
  ]);
  expect((await listLeaseEvents(db, taskId)).at(-1)).toMatchObject({ kind: "resumed" });
  expect((await listWriteIntents(db, taskId)).map((intent) => intent.state)).toEqual([
    "CONFIRMED",
    "CONFIRMED",
  ]);
});

test("a run that names no arm runs call-level checkpoint recovery, which verifies", async () => {
  const service = bookingService({ delivery: lostHold });
  const taskId = await confirmedTask(service.businessPackage, {});

  const { outcome } = await runTurnWith(
    service.businessPackage,
    [book, { content: "Booked." }],
    quickVerification,
  );

  expect(outcome).toEqual({ taskId, result: "waiting_user" });
  expect(service.sent.map((write) => write.operation)).toEqual(["hold_room", "issue_voucher"]);
  expect(service.verifications).toHaveLength(1);
});

const verificationFaults: VerificationFault[] = ["unavailable", "hang"];

const quickTimeout = { retryPolicy: { ...defaultRetryPolicy, requestTimeoutMs: 100 } };

async function wakeAfter(ms: number): Promise<string[]> {
  return wakeDueTasks(db, { now: () => new Date(Date.now() + ms) });
}

const pastFirstProbe = 61_000;
const pastLongestWait = 7 * 60 * 60_000;

test.each(verificationFaults)(
  "a verification the business service leaves unanswered once (%s) is asked again, and its later answer counts",
  async (fault) => {
    const service = bookingService({
      delivery: lostHold,
      verificationFault: (_operation, n) => (n === 1 ? fault : undefined),
    });
    const taskId = await confirmedTask(service.businessPackage, quickTimeout);

    const { outcome } = await runTurnWith(
      service.businessPackage,
      [book, { content: "Booked." }],
      quickVerification,
    );

    expect(outcome).toEqual({ taskId, result: "waiting_user" });
    expect(service.verifications).toHaveLength(2);
    expect((await listWriteIntents(db, taskId)).map((intent) => intent.state)).toEqual([
      "VERIFIED_DONE",
      "CONFIRMED",
    ]);
  },
);

test.each(verificationFaults)(
  "a verification left unanswered through its retries (%s) waits for the service, then finds the write and never repeats it",
  async (fault) => {
    let down = true;
    const service = bookingService({
      delivery: lostHold,
      verificationFault: () => (down ? fault : undefined),
    });
    const taskId = await confirmedTask(service.businessPackage, quickTimeout);

    const waiting = await runTurnWith(service.businessPackage, [book], quickVerification);

    expect(waiting.outcome).toEqual({ taskId, result: "waiting_external" });
    expect(service.verifications).toHaveLength(3);
    expect(await getTask(db, taskId)).toMatchObject({ state: "WAITING_EXTERNAL", owner: null });
    expect(await listWriteIntents(db, taskId)).toMatchObject([
      { operation: "hold_room", state: "UNKNOWN" },
    ]);

    expect(await wakeAfter(pastFirstProbe)).toContain(taskId);
    const stillDown = await runTurnWith(service.businessPackage, [], quickVerification);
    expect(stillDown.outcome).toEqual({ taskId, result: "waiting_external" });
    const notices = (await listUserVisibleMessages(db, taskId)).filter(
      (message) => message.payload?.kind === "waiting_external",
    );
    expect(notices).toHaveLength(1);

    down = false;
    expect(await wakeAfter(3 * pastFirstProbe)).toContain(taskId);
    const resumed = await runTurnWith(
      service.businessPackage,
      [{ content: "Booked." }],
      quickVerification,
    );

    expect(resumed.outcome).toEqual({ taskId, result: "waiting_user" });
    expect(service.sent.map((write) => write.operation)).toEqual(["hold_room", "issue_voucher"]);
    expect((await listWriteIntents(db, taskId)).map((intent) => intent.state)).toEqual([
      "VERIFIED_DONE",
      "CONFIRMED",
    ]);
  },
);

test("a task back from the wait with every write found done runs the call again and reuses their results", async () => {
  let down = true;
  const service = bookingService({
    delivery: (operation) => (operation === "issue_voucher" ? "lose" : "answer"),
    verificationFault: () => (down ? "unavailable" : undefined),
  });
  const taskId = await confirmedTask(service.businessPackage, quickTimeout);
  const waiting = await runTurnWith(service.businessPackage, [book], quickVerification);
  expect(waiting.outcome).toEqual({ taskId, result: "waiting_external" });

  down = false;
  expect(await wakeAfter(pastFirstProbe)).toContain(taskId);
  const { model, outcome } = await runTurnWith(
    service.businessPackage,
    [{ content: "Booked." }],
    quickVerification,
  );

  const [hold, voucher] = await listWriteIntents(db, taskId);
  expect([hold?.state, voucher?.state]).toEqual(["CONFIRMED", "VERIFIED_DONE"]);
  expect(outcome).toEqual({ taskId, result: "waiting_user" });
  expect(lastToolResult(model.requests[0])).toEqual({
    hold_room: hold?.result,
    issue_voucher: voucher?.result,
  });
  expect(service.sent.map((write) => write.operation)).toEqual(["hold_room", "issue_voucher"]);
});

test("a verification still unanswered at the longest wait hands the task off with the write marked as unknown", async () => {
  const service = bookingService({ delivery: lostHold, verificationFault: () => "unavailable" });
  const taskId = await confirmedTask(service.businessPackage);
  await runTurnWith(service.businessPackage, [book], quickVerification);
  await wakeAfter(pastLongestWait);

  const { outcome } = await runTurnWith(service.businessPackage, [], {
    ...quickVerification,
    now: () => new Date(Date.now() + pastLongestWait),
  });

  expect(outcome).toEqual({ taskId, result: "handed_off" });
  expect((await getHandoff(db, taskId))?.info).toMatchObject({
    reason: "EXTERNAL_WAIT_EXCEEDED",
    trigger: "RETRIES_EXHAUSTED",
    writeIntents: [{ operation: "hold_room", state: "UNKNOWN", tookEffect: null }],
  });
});

test("a peer that takes over while the business service leaves verification unanswered waits for it instead of handing off", async () => {
  const service = bookingService({ delivery: lostHold, verificationFault: () => "unavailable" });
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

  const { outcome } = await runTurnWith(service.businessPackage, [], {
    ...quickVerification,
    owner: "executor-2",
  });

  expect(outcome).toEqual({ taskId, result: "waiting_external" });
});
