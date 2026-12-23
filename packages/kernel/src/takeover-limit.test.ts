import { setTimeout as sleep } from "node:timers/promises";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { runs, tasks } from "./db/schema.ts";
import {
  type Arm,
  arms,
  type BusinessPackage,
  createExecutor,
  createRun,
  createScriptedModel,
  createTask,
  type ExecutionDb,
  type ExecutorOptions,
  expireLeases,
  faultPlanOfRun,
  faultPointNames,
  getHandoff,
  getTask,
  listFaultFirings,
  listLeaseEvents,
  listUserVisibleMessages,
  modelOfRun,
  postCustomerMessage,
  type TurnOutcome,
  wakeDueTasks,
} from "./index.ts";
import { maxTakeoversPerTurn } from "./takeover-limit.ts";
import {
  bookingService,
  type ExecutionTestDatabase,
  type RunSettingsInput,
  startExecutionTestDatabase,
  stockPackage,
  sweepUntilExpired,
  taskWithMessage,
} from "./testing.ts";

let database: ExecutionTestDatabase;
let db: ExecutionDb;

beforeAll(async () => {
  database = await startExecutionTestDatabase();
  db = database.db;
});

afterEach(async () => {
  await db.update(tasks).set({
    state: "CLOSED",
    owner: null,
    leaseUntil: null,
    nextProbeAt: null,
    handoffReason: null,
  });
});

afterAll(async () => {
  await database.close();
});

const noTools: BusinessPackage = { systemPrompt: "You are a test agent.", tools: [] };

const outOfLines = createScriptedModel([]);

function serve(
  options: Partial<ExecutorOptions> & Pick<ExecutorOptions, "model">,
): Promise<TurnOutcome | undefined> {
  return createExecutor({
    db,
    owner: "executor-1",
    businessPackage: noTools,
    onError: () => {},
    ...options,
  }).runOnce();
}

async function losesItsLease(
  taskId: string,
  options: Partial<ExecutorOptions> & Pick<ExecutorOptions, "model">,
  times = 1,
): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await expect(serve(options)).rejects.toThrow();
    await db.update(tasks).set({ leaseUntil: sql`now()` }).where(eq(tasks.id, taskId));
    await sweepUntilExpired(db, taskId);
  }
}

async function expiries(taskId: string): Promise<number> {
  return (await listLeaseEvents(db, taskId)).filter(({ kind }) => kind === "expired").length;
}

async function expectNobodyCanClaim(taskId: string): Promise<void> {
  const before = await listLeaseEvents(db, taskId);
  expect(await expireLeases(db)).toEqual([]);
  expect(await serve({ model: createScriptedModel([{ content: "hello" }]) })).toBeUndefined();
  expect(await listLeaseEvents(db, taskId)).toEqual(before);
}

const continuingArms = arms.filter((arm) => arm !== "handoff_on_failure");

test.each(continuingArms)(
  "under %s, a turn that every holder drops, its scripted model having no line for it, goes to a human once the limit is passed and is never claimed again",
  async (arm) => {
    const taskId = await taskWithMessage(db, "a message the script never expected", { arm });
    const model = modelOfRun(db);
    await losesItsLease(taskId, { model }, maxTakeoversPerTurn + 1);

    expect(await serve({ model })).toEqual({ taskId, result: "handed_off" });

    expect(await getTask(db, taskId)).toMatchObject({
      state: "HANDED_OFF",
      handoffReason: "TAKEOVER_LIMIT_EXCEEDED",
      owner: null,
    });
    const handoff = await getHandoff(db, taskId);
    expect(handoff?.info).toMatchObject({
      reason: "TAKEOVER_LIMIT_EXCEEDED",
      trigger: "LEASE_EXPIRED",
      customerRequest: { messages: ["a message the script never expected"] },
      writeIntents: [],
    });
    expect(handoff?.summary).toContain(
      "转人工原因：TAKEOVER_LIMIT_EXCEEDED（同一轮内租约多次过期，接管次数超出上限）",
    );
    expect(handoff?.summary).toContain("故障触发：LEASE_EXPIRED");
    await expectNobodyCanClaim(taskId);
  },
);

test("handoff on failure still hands off at its first takeover, for the reason it always gave", async () => {
  const taskId = await taskWithMessage(db, "hi", { arm: "handoff_on_failure" });
  const model = modelOfRun(db);
  await losesItsLease(taskId, { model });

  expect(await serve({ model })).toEqual({ taskId, result: "handed_off" });

  expect(await getTask(db, taskId)).toMatchObject({ handoffReason: "LEASE_EXPIRED" });
});

test("a turn taken over as often as the limit allows is still finished by the last holder", async () => {
  const taskId = await taskWithMessage(db, "hi");
  await losesItsLease(taskId, { model: outOfLines }, maxTakeoversPerTurn);
  expect(await expiries(taskId)).toBe(maxTakeoversPerTurn);

  const model = createScriptedModel([{ content: "hello" }]);
  expect(await serve({ model })).toEqual({ taskId, result: "waiting_user" });

  expect((await listUserVisibleMessages(db, taskId)).at(-1)).toMatchObject({ content: "hello" });
});

test("each customer message starts the count again", async () => {
  const taskId = await taskWithMessage(db, "one");
  for (const reply of ["first", "second"]) {
    await losesItsLease(taskId, { model: outOfLines }, maxTakeoversPerTurn);
    expect(await serve({ model: createScriptedModel([{ content: reply }]) })).toEqual({
      taskId,
      result: "waiting_user",
    });
    await postCustomerMessage(db, taskId, "next");
  }
  await losesItsLease(taskId, { model: outOfLines }, maxTakeoversPerTurn + 1);
  expect(await serve({ model: createScriptedModel([{ content: "third" }]) })).toEqual({
    taskId,
    result: "handed_off",
  });
});

test("probes of a business service that stays away are not takeovers, however many there are", async () => {
  const service = { up: false };
  const { businessPackage } = stockPackage({ A: 3 });
  const [lookUpStock] = businessPackage.tools;
  if (lookUpStock?.kind !== "read") {
    throw new Error("The stock package has no read tool");
  }
  const flaky: BusinessPackage = {
    ...businessPackage,
    tools: [
      {
        ...lookUpStock,
        async run(parameters, context) {
          return service.up
            ? lookUpStock.run(parameters, context)
            : { status: "unavailable", error: { code: "SERVICE_UNAVAILABLE", message: "later" } };
        },
      },
    ],
  };
  const taskId = await taskWithMessage(db, "how many A?", {
    retryPolicy: { maxAttempts: 1 },
    externalWait: { initialProbeDelayMs: 1, probeBackoffMultiplier: 1 },
  });
  const model = createScriptedModel([
    { toolCalls: [{ name: "look_up_stock", arguments: { sku: "A" } }] },
    () => {
      throw new Error("nobody expected this");
    },
    { content: "3 left." },
  ]);
  for (let i = 0; i < maxTakeoversPerTurn + 3; i += 1) {
    expect(await serve({ model, businessPackage: flaky })).toEqual({
      taskId,
      result: "waiting_external",
    });
    await sleep(5);
    expect(await wakeDueTasks(db)).toEqual([taskId]);
  }
  service.up = true;
  await losesItsLease(taskId, { model, businessPackage: flaky });

  expect(await serve({ model, businessPackage: flaky })).toEqual({
    taskId,
    result: "waiting_user",
  });
});

const booking = { roomId: "R7", nights: 2 };
const book = { toolCalls: [{ name: "book_room", arguments: booking }] };
const quickVerification = {
  writeDeadlineMs: 50,
  verificationMarginMs: 0,
  verificationRetryDelaysMs: [],
};

async function confirmedBooking(
  businessPackage: BusinessPackage,
  settings: RunSettingsInput,
): Promise<string> {
  const taskId = await taskWithMessage(db, "book R7 for two nights", settings);
  const confirmation = { tool: "book_room", parameters: booking, message: "Book R7?" };
  await serve({
    businessPackage,
    model: createScriptedModel([
      { toolCalls: [{ name: "request_confirmation", arguments: confirmation }] },
    ]),
  });
  const request = (await listUserVisibleMessages(db, taskId)).at(-1);
  await postCustomerMessage(db, taskId, "yes", { confirms: request?.seq ?? -1 });
  return taskId;
}

async function bookingOverTheLimit(
  settings: RunSettingsInput,
  onVerify: (inClosing: boolean) => Promise<void>,
) {
  const closing = { now: false };
  const service = bookingService({
    delivery: () => "lose",
    onVerify: () => onVerify(closing.now),
  });
  const { businessPackage } = service;
  const taskId = await confirmedBooking(businessPackage, settings);
  const options = { ...quickVerification, businessPackage };
  await losesItsLease(taskId, {
    ...options,
    model: createScriptedModel([book]),
    onFaultPoint(point) {
      if (point.name === "after_unknown") {
        throw new Error("executor dropped");
      }
    },
  });
  await losesItsLease(taskId, { ...options, model: outOfLines }, maxTakeoversPerTurn);
  closing.now = true;
  const closeOut = (extra: Partial<ExecutorOptions> = {}) =>
    serve({ ...options, model: createScriptedModel([]), ...extra });
  return { taskId, service, closeOut };
}

async function verificationIsBroken(): Promise<void> {
  throw new Error("verification is broken");
}

test("a write of unknown outcome is verified once more before the task goes to a human", async () => {
  const { taskId, closeOut } = await bookingOverTheLimit({}, async (inClosing) => {
    if (!inClosing) {
      await verificationIsBroken();
    }
  });

  expect(await closeOut()).toEqual({ taskId, result: "handed_off" });

  expect((await getHandoff(db, taskId))?.info).toMatchObject({
    reason: "TAKEOVER_LIMIT_EXCEEDED",
    writeIntents: [{ operation: "hold_room", state: "VERIFIED_DONE", tookEffect: true }],
  });
});

test.each<Arm>(["call_checkpoint", "turn_rerun", "no_recheck", "handoff_on_failure"])(
  "when that verification throws under %s, the task goes to a human all the same, told that the write may or may not have taken effect",
  async (arm) => {
    const { taskId, closeOut, service } = await bookingOverTheLimit({ arm }, verificationIsBroken);
    const asked = service.verifications.length;

    expect(await closeOut()).toEqual({ taskId, result: "handed_off" });

    expect(service.verifications).toHaveLength(asked + 1);
    const handoff = await getHandoff(db, taskId);
    expect(handoff?.info).toMatchObject({
      reason: "TAKEOVER_LIMIT_EXCEEDED",
      trigger: "LEASE_EXPIRED",
      writeIntents: [
        { operation: "hold_room", state: "UNKNOWN", tookEffect: null, verification: null },
      ],
    });
    expect(handoff?.summary).toContain("UNKNOWN，无法确定是否生效");
    await expectNobodyCanClaim(taskId);
  },
);

test("a verification that never answers, not even to its abort signal, is given up on, and the task goes to a human with the write marked as unknown", async () => {
  const { taskId, closeOut, service } = await bookingOverTheLimit(
    { retryPolicy: { requestTimeoutMs: 100 } },
    (inClosing) => (inClosing ? new Promise(() => {}) : verificationIsBroken()),
  );
  const asked = service.verifications.length;

  expect(await closeOut({ verificationRetryDelaysMs: [10] })).toEqual({
    taskId,
    result: "handed_off",
  });

  expect(service.verifications).toHaveLength(asked + 2);
  expect((await getHandoff(db, taskId))?.info).toMatchObject({
    reason: "TAKEOVER_LIMIT_EXCEEDED",
    trigger: "LEASE_EXPIRED",
    writeIntents: [
      {
        operation: "hold_room",
        state: "HANDOFF",
        tookEffect: null,
        verification: "inconclusive",
        error: { code: "VERIFICATION_INCONCLUSIVE" },
      },
    ],
  });
  await expectNobodyCanClaim(taskId);
});

test.each([
  { takeovers: maxTakeoversPerTurn, unanswered: "waiting_external", answered: "waiting_user" },
  { takeovers: maxTakeoversPerTurn + 1, unanswered: "handed_off", answered: undefined },
])(
  "waits for a business service that leaves verification unanswered do not count, the $takeovers takeovers after them do: $unanswered",
  async ({ takeovers, unanswered, answered }) => {
    const verification = { now: "unanswered" as "unanswered" | "broken" | "answered" };
    const { sent, businessPackage } = bookingService({
      delivery: (operation) => (operation === "hold_room" ? "lose" : "answer"),
      verificationFault: () => (verification.now === "unanswered" ? "unavailable" : undefined),
      onVerify: async () => {
        if (verification.now === "broken") {
          await verificationIsBroken();
        }
      },
    });
    const taskId = await confirmedBooking(businessPackage, {
      externalWait: { initialProbeDelayMs: 1, probeBackoffMultiplier: 1 },
    });
    const model = createScriptedModel([book, { content: "Booked." }]);
    const options = { ...quickVerification, businessPackage, model };
    const probeDue = async () => {
      await sleep(5);
      expect(await wakeDueTasks(db)).toEqual([taskId]);
    };
    for (let i = 0; i < maxTakeoversPerTurn + 3; i += 1) {
      expect(await serve(options)).toEqual({ taskId, result: "waiting_external" });
      await probeDue();
    }
    verification.now = "broken";
    await losesItsLease(taskId, options, takeovers);

    verification.now = "unanswered";
    expect(await serve(options)).toEqual({ taskId, result: unanswered });

    if (answered !== undefined) {
      await probeDue();
      verification.now = "answered";
      expect(await serve(options)).toEqual({ taskId, result: answered });
      expect(sent.map((write) => write.operation)).toEqual(["hold_room", "issue_voucher"]);
    }
  },
);

test("the arm without verification goes to a human without one, its write still marked unknown", async () => {
  const service = bookingService({ delivery: () => "lose" });
  const { businessPackage } = service;
  const taskId = await confirmedBooking(businessPackage, { arm: "no_verify" });
  await losesItsLease(
    taskId,
    {
      businessPackage,
      model: createScriptedModel([book]),
      onFaultPoint(point) {
        if (point.name === "after_unknown") {
          throw new Error("executor dropped");
        }
      },
    },
    maxTakeoversPerTurn + 1,
  );

  expect(await serve({ businessPackage, model: createScriptedModel([]) })).toEqual({
    taskId,
    result: "handed_off",
  });

  expect(service.verifications).toEqual([]);
  expect((await getHandoff(db, taskId))?.info).toMatchObject({
    reason: "TAKEOVER_LIMIT_EXCEEDED",
    writeIntents: [{ operation: "hold_room", state: "UNKNOWN", tookEffect: null }],
  });
});

test("when the holder closing the turn is itself lost while verifying, the next one hands off without asking again", async () => {
  const { taskId, closeOut, service } = await bookingOverTheLimit({}, async (inClosing) => {
    if (!inClosing) {
      await verificationIsBroken();
    }
    await sleep(600);
  });
  expect(await closeOut({ leaseSeconds: 0.3, heartbeatIntervalMs: 60_000 })).toEqual({
    taskId,
    result: "lease_lost",
  });
  await sweepUntilExpired(db, taskId);
  const asked = service.verifications.length;

  expect(await closeOut()).toEqual({ taskId, result: "handed_off" });

  expect(service.verifications).toHaveLength(asked);
  expect((await getHandoff(db, taskId))?.info).toMatchObject({
    reason: "TAKEOVER_LIMIT_EXCEEDED",
    writeIntents: [{ operation: "hold_room", state: "UNKNOWN", tookEffect: null }],
  });
});

test("a task whose run settings cannot be read, so that it never gets as far as a model, still goes to a human", async () => {
  const taskId = await taskWithMessage(db, "hi", {});
  const { runId } = (await getTask(db, taskId)) ?? {};
  await db
    .update(runs)
    .set({ config: { from: "another version" } })
    .where(eq(runs.id, runId ?? ""));
  const model = modelOfRun(db);
  await losesItsLease(taskId, { model }, maxTakeoversPerTurn + 1);

  expect(await serve({ model })).toEqual({ taskId, result: "handed_off" });

  expect(await getTask(db, taskId)).toMatchObject({ handoffReason: "TAKEOVER_LIMIT_EXCEEDED" });
});

test("every fault point a presenter can arm going off in one turn stays within the limit", async () => {
  const { sent, businessPackage: rooms } = bookingService({
    delivery: (operation, n) => (operation === "issue_voucher" && n === 1 ? "lose" : "answer"),
  });
  const businessPackage: BusinessPackage = {
    ...rooms,
    tools: [...rooms.tools, ...stockPackage({ A: 3 }).businessPackage.tools],
  };
  const confirmation = { tool: "book_room", parameters: booking, message: "Book R7?" };
  const run = await createRun(db, {
    scenario: "every-fault-in-one-turn",
    config: {
      model: {
        kind: "scripted",
        turns: [
          [{ toolCalls: [{ name: "request_confirmation", arguments: confirmation }] }],
          [
            { toolCalls: [{ name: "look_up_stock", arguments: { sku: "A" } }] },
            { content: "Booking it now.", ...book },
            { content: "Booked." },
          ],
        ],
      },
      faultPlan: faultPointNames.map((point) => ({ point })),
    },
  });
  const { id: taskId } = await createTask(db, { customerId: "C1", runId: run.id });
  await postCustomerMessage(db, taskId, "book R7");
  const options = {
    ...quickVerification,
    businessPackage,
    model: modelOfRun(db),
    onFaultPoint: faultPlanOfRun({
      db,
      owner: "executor-1",
      fire() {
        throw new Error("executor dropped");
      },
    }),
  };
  await serve(options);
  const request = (await listUserVisibleMessages(db, taskId)).at(-1);
  await postCustomerMessage(db, taskId, "yes", { confirms: request?.seq ?? -1 });

  await losesItsLease(taskId, options, faultPointNames.length);
  expect(await serve(options)).toEqual({ taskId, result: "waiting_user" });

  expect(await listFaultFirings(db, run.id)).toHaveLength(faultPointNames.length);
  expect(new Set(sent.map(({ operationId }) => operationId)).size).toBe(2);
});
