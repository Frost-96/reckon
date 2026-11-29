import { afterAll, beforeAll, expect, onTestFinished, test } from "vitest";
import { z } from "zod";
import {
  type Arm,
  type BusinessPackage,
  createExecutor,
  createRun,
  createScriptedModel,
  createTask,
  createWatchdog,
  defaultRetryPolicy,
  defineWriteTool,
  type ExecutionDb,
  type ExecutorOptions,
  type FaultPoint,
  getTask,
  listLeaseEvents,
  listUserVisibleMessages,
  listWriteIntents,
  type ModelRequest,
  postCustomerMessage,
  readStepLog,
  type ScriptedStep,
  type WriteOutcome,
  type WriteRequest,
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

interface SentWrite {
  operation: string;
  operationId: string;
  parameters: unknown;
  deadline: Date;
}

interface Verification {
  operation: string;
  operationId: string;
  // By the business clock (here the wall clock, as the executor's default).
  at: Date;
}

// How the service treats the n-th request (from 1) of an operation:
// answer: commits (or replays the earlier commit) and answers;
// lose: commits, but the response never reaches the executor;
// hang: neither commits nor answers, until the executor gives up on it;
// mismatch: refuses it, the operation ID being already taken by a write with other parameters;
// fail: commits, then the call fails in a way that tells the executor nothing (it throws).
type Delivery = "answer" | "lose" | "hang" | "mismatch" | "fail";

const mismatch = {
  code: "IDEMPOTENCY_KEY_PARAMETER_MISMATCH",
  message: "This idempotency key was used with different parameters",
};

interface BookingServiceOptions {
  delivery?: (operation: string, n: number) => Delivery;
  // True when the service cannot tell about the n-th verification (from 1) of an operation.
  cannotTell?: (operation: string, n: number) => boolean;
  // Runs as a verification arrives, before the service answers it.
  onVerify?: () => Promise<void>;
}

// A domain-neutral idempotent write service the test controls: holding a room, then issuing a
// voucher for the hold. The operation ID is the idempotency key. It records every request it
// receives and every verification it is asked for.
function bookingService({
  delivery = () => "answer",
  cannotTell = () => false,
  onVerify,
}: BookingServiceOptions = {}) {
  const sent: SentWrite[] = [];
  const verifications: Verification[] = [];
  const committed = new Map<string, { parameters: unknown; result: unknown }>();

  async function receive(
    operation: string,
    request: WriteRequest,
    result: () => unknown,
  ): Promise<WriteOutcome> {
    const { operationId, parameters, deadline, signal } = request;
    sent.push({ operation, operationId, parameters, deadline });
    const n = sent.filter((write) => write.operation === operation).length;
    const how = delivery(operation, n);
    if (how === "mismatch") {
      return { status: "parameter_mismatch", error: mismatch };
    }
    if (how === "hang") {
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    const earlier = committed.get(operationId);
    if (earlier === undefined) {
      committed.set(operationId, { parameters, result: result() });
    }
    const commit = committed.get(operationId);
    if (how === "lose") {
      return { status: "unknown" };
    }
    if (how === "fail") {
      throw new Error("The connection broke in a way nobody classified");
    }
    return { status: "done", result: commit?.result };
  }

  function verify(operation: string) {
    return async ({ operationId }: { operationId: string }) => {
      verifications.push({ operation, operationId, at: new Date() });
      await onVerify?.();
      const n = verifications.filter((asked) => asked.operation === operation).length;
      if (cannotTell(operation, n)) {
        return { status: "inconclusive" as const };
      }
      const commit = committed.get(operationId);
      return commit === undefined
        ? { status: "absent" as const }
        : { status: "done" as const, result: commit.result };
    };
  }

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
            parameters: (booking, { customerId }) => ({ customerId, ...booking }),
            send: (request) =>
              receive("hold_room", request, () => ({
                holdId: `H-${request.operationId.slice(0, 8)}`,
              })),
            verify: verify("hold_room"),
          },
          {
            name: "issue_voucher",
            parameters: (_booking, { earlier }) => ({
              holdId: z.object({ holdId: z.string() }).parse(earlier[0]).holdId,
            }),
            send: (request) =>
              receive("issue_voucher", request, () => ({
                voucherId: `V-${request.operationId.slice(0, 8)}`,
              })),
            verify: verify("issue_voucher"),
          },
        ],
      }),
    ],
  };
  return { sent, verifications, businessPackage };
}

// The run's own scripted model goes unused: each test gives its executor a model.
const scripted = { kind: "scripted" as const, turns: [] };

const booking = { roomId: "R7", nights: 2 };
const book = { toolCalls: [{ name: "book_room", arguments: booking }] };

// Short enough that a stopped heartbeat loses the lease while the executor waits to verify.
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

function lastToolResult(request: ModelRequest | undefined): unknown {
  const message = request?.messages.at(-1);
  if (message?.role !== "tool") {
    throw new Error("The request does not end with a tool result");
  }
  return JSON.parse(message.content);
}

// Turn 1 asks to confirm the booking; the customer confirms it, which starts turn 2. Given a
// run configuration, the task belongs to a run of it.
async function confirmedTask(
  businessPackage: BusinessPackage,
  runConfig?: { arm?: Arm },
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
  // Sweeps as the API's watchdog does, so a heartbeat that stopped while waiting would lose the lease.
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

test("a write that timed out and is verified absent goes out again under its original operation ID and parameters", async () => {
  const service = bookingService({
    delivery: (operation, n) => (operation === "hold_room" && n === 1 ? "hang" : "answer"),
  });
  const taskId = await confirmedTask(service.businessPackage);

  const { outcome } = await runTurnWith(service.businessPackage, [book, { content: "Booked." }], {
    retryPolicy: { ...defaultRetryPolicy, requestTimeoutMs: 50 },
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

const lostHold = (operation: string, n: number): Delivery =>
  operation === "hold_room" && n === 1 ? "lose" : "answer";

// Fast verification: no wait past the deadline, short pauses before asking again.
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
  ).toBeGreaterThanOrEqual(100);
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
  expect(await getTask(db, taskId)).toMatchObject({ state: "HANDED_OFF", owner: null });
  expect(await listWriteIntents(db, taskId)).toMatchObject([
    { operation: "hold_room", state: "HANDOFF", error: mismatch },
  ]);
  // The call is logged with what stopped it, though the model never sees it.
  expect((await readStepLog(db, taskId)).at(-1)).toMatchObject({
    kind: "tool",
    input: { name: "book_room" },
    output: { error: { ...mismatch, operation: "hold_room" } },
  });
});

// The executor drops itself where the plan says, leaving its lease to run out.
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
  // The interrupted call ran again from the step log, reusing the verified result.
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
  expect(await getTask(db, taskId)).toMatchObject({ state: "HANDED_OFF", owner: null });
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
  // Started over: the first request ends with the customer's message, not a tool result.
  expect(model.requests).toHaveLength(2);
  expect(model.requests[0]?.messages.at(-1)).toMatchObject({ role: "user" });
  expect(service.sent.map((write) => write.operation)).toEqual(["hold_room", "issue_voucher"]);
  expect((await listWriteIntents(db, taskId)).map((intent) => intent.state)).toEqual([
    "VERIFIED_DONE",
    "CONFIRMED",
  ]);
});

// So long that waiting for it would time the test out.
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
  // The service answered the second send with the first send's commit.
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
