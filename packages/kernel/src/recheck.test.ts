import { afterAll, beforeAll, expect, test } from "vitest";
import { z } from "zod";
import {
  type AssessInput,
  type BusinessPackage,
  ConfirmationNotPendingError,
  createExecutor,
  createScriptedModel,
  createTask,
  type Disposition,
  defaultRetryPolicy,
  defineReadTool,
  type ExecutionDb,
  type ExecutorOptions,
  type FaultPoint,
  getHandoff,
  getTask,
  listRechecks,
  listTimeline,
  listUserVisibleMessages,
  listWriteIntents,
  type ModelMessage,
  type ModelRequest,
  postCustomerMessage,
  type ScriptedStep,
} from "./index.ts";
import {
  type BookingServiceOptions,
  bookingService,
  type Delivery,
  type ExecutionTestDatabase,
  lastToolResult,
  type RunSettingsInput,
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

function roomPackage(
  options: {
    disposition?: Disposition;
    withAssess?: boolean;
    delivery?: (operation: string, n: number) => Delivery;
    tool?: BookingServiceOptions["tool"];
  } = {},
) {
  const rates: Record<string, number> = { R7: 100 };
  const rateLookups: string[] = [];
  const assessed: AssessInput[] = [];
  const service = bookingService({
    ...(options.delivery === undefined ? {} : { delivery: options.delivery }),
    ...(options.tool === undefined ? {} : { tool: options.tool }),
  });
  const businessPackage: BusinessPackage = {
    ...service.businessPackage,
    tools: [
      defineReadTool({
        kind: "read",
        name: "look_up_rate",
        description: "Nightly rate of one room",
        parameters: z.object({ roomId: z.string() }),
        volatility: "volatile",
        async run({ roomId }) {
          rateLookups.push(roomId);
          return { ok: true, value: { roomId, rate: rates[roomId] } };
        },
      }),
      ...service.businessPackage.tools,
    ],
    ...(options.withAssess === false
      ? {}
      : {
          assess(input: AssessInput): Disposition {
            assessed.push(structuredClone(input));
            return options.disposition ?? { kind: "continue" };
          },
        }),
  };
  return { rates, rateLookups, assessed, service, businessPackage };
}

const booking = { roomId: "R7", nights: 2 };
const lookUpRate = { toolCalls: [{ name: "look_up_rate", arguments: { roomId: "R7" } }] };
const askToConfirm = (parameters: unknown) => ({
  toolCalls: [
    {
      name: "request_confirmation",
      arguments: { tool: "book_room", parameters, message: "Book R7?" },
    },
  ],
});
const book = (parameters: unknown = booking) => ({
  toolCalls: [{ name: "book_room", arguments: parameters }],
});

const shortLease = { leaseSeconds: 0.5, heartbeatIntervalMs: 100, writeDeadlineMs: 0 };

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

async function confirmLatest(taskId: string): Promise<void> {
  const request = (await listUserVisibleMessages(db, taskId)).at(-1);
  if (request?.payload?.kind !== "confirmation_request") {
    throw new Error("No confirmation was requested");
  }
  await postCustomerMessage(db, taskId, "yes", { confirms: request.seq });
}

async function droppedWhileBooking(
  businessPackage: BusinessPackage,
  dropAt: FaultPoint["name"],
  settings?: RunSettingsInput,
): Promise<string> {
  const taskId = await taskWithMessage(db, "book R7 for two nights", settings);
  await runTurnWith(businessPackage, [lookUpRate, askToConfirm(booking)]);
  await confirmLatest(taskId);
  const crash = new Error(`executor dropped at ${dropAt}`);
  await expect(
    runTurnWith(businessPackage, [book()], {
      ...shortLease,
      onFaultPoint(point) {
        if (point.name === dropAt) {
          throw crash;
        }
      },
    }),
  ).rejects.toThrow(crash);
  await sweepUntilExpired(db, taskId);
  return taskId;
}

function systemMessagesAfterTheFirst(request: ModelRequest | undefined) {
  return (request?.messages ?? []).slice(1).filter((message) => message.role === "system");
}

test("a peer reruns the task's volatile reads after a takeover and, when nothing changed, adds nothing to the model's context", async () => {
  const rooms = roomPackage();
  const taskId = await droppedWhileBooking(rooms.businessPackage, "after_prepared");

  const { model, outcome } = await runTurnWith(rooms.businessPackage, [{ content: "Booked." }]);

  expect(outcome).toEqual({ taskId, result: "waiting_user" });
  expect(rooms.rateLookups).toEqual(["R7", "R7"]);
  expect(rooms.assessed).toEqual([]);
  expect(systemMessagesAfterTheFirst(model.requests[0])).toEqual([]);
  expect(await listRechecks(db, taskId)).toMatchObject([
    {
      version: 3,
      reads: [{ tool: "look_up_rate", changed: false }],
      changes: [],
      disposition: "continue",
      reason: null,
    },
  ]);
  expect((await listWriteIntents(db, taskId)).map((intent) => intent.state)).toEqual([
    "CONFIRMED",
    "CONFIRMED",
  ]);
});

function lostHold(operation: string, n: number): Delivery {
  return operation === "hold_room" && n === 1 ? "lose" : "answer";
}

const rateChanged = { code: "RATE_CHANGED", message: "The nightly rate changed" };
const rateBefore = { roomId: "R7", rate: 100 };
const rateAfter = { roomId: "R7", rate: 120 };
const rateChange = {
  tool: "look_up_rate",
  parameters: { roomId: "R7" },
  before: rateBefore,
  after: rateAfter,
};

function parsedNotice(message: ModelMessage | undefined) {
  expect(message?.role).toBe("system");
  return JSON.parse(message?.content ?? "null");
}

function notice(disposition: string, reason: unknown) {
  return {
    recheck: { disposition, reason, instruction: expect.any(String), changes: [rateChange] },
  };
}

test("a change goes to assess with the task's write intents and confirmation; reconfirm invalidates the confirmation and tells the model, and the write later goes out with the newly confirmed parameters under its original operation ID", async () => {
  const rooms = roomPackage({ disposition: { kind: "reconfirm", reason: rateChanged } });
  const taskId = await droppedWhileBooking(rooms.businessPackage, "after_prepared");
  const [prepared] = await listWriteIntents(db, taskId);
  rooms.rates.R7 = 120;

  const threeNights = { roomId: "R7", nights: 3 };
  const peer = await runTurnWith(rooms.businessPackage, [askToConfirm(threeNights)]);

  expect(peer.outcome).toEqual({ taskId, result: "waiting_user" });
  expect(rooms.assessed).toEqual([
    {
      customerId: "C1",
      changes: [rateChange],
      writeIntents: [
        {
          operationId: prepared?.operationId,
          tool: "book_room",
          operation: "hold_room",
          state: "PREPARED",
          parameters: { customerId: "C1", ...booking },
          result: null,
          error: null,
          verification: null,
          tookEffect: false,
        },
      ],
      confirmation: { tool: "book_room", parameters: booking },
    },
  ]);
  const messages = peer.model.requests[0]?.messages ?? [];
  expect(JSON.parse(messages.at(-2)?.content ?? "null")).toEqual({
    error: { code: "CONFIRMATION_REQUIRED", message: expect.any(String) },
  });
  expect(parsedNotice(messages.at(-1))).toEqual(notice("reconfirm", rateChanged));
  expect(rooms.service.sent).toEqual([]);
  expect(await listRechecks(db, taskId)).toMatchObject([
    { disposition: "reconfirm", reason: rateChanged, reads: [{ changed: true }] },
  ]);

  await confirmLatest(taskId);
  const next = await runTurnWith(rooms.businessPackage, [
    book(threeNights),
    { content: "Booked." },
  ]);

  expect(next.outcome).toEqual({ taskId, result: "waiting_user" });
  expect(rooms.service.sent).toMatchObject([
    {
      operation: "hold_room",
      operationId: prepared?.operationId,
      parameters: { customerId: "C1", ...threeNights },
    },
    { operation: "issue_voucher" },
  ]);
  expect(systemMessagesAfterTheFirst(next.model.requests[0])).toEqual([messages.at(-1)]);
});

test("after reconfirm, the timeline shows the hold prepared with the first parameters, its parameters replaced by the newly confirmed ones while still PREPARED, then sent with them", async () => {
  const rooms = roomPackage({ disposition: { kind: "reconfirm", reason: rateChanged } });
  const taskId = await droppedWhileBooking(rooms.businessPackage, "after_prepared");
  rooms.rates.R7 = 120;
  const threeNights = { roomId: "R7", nights: 3 };
  await runTurnWith(rooms.businessPackage, [askToConfirm(threeNights)]);
  await confirmLatest(taskId);

  await runTurnWith(rooms.businessPackage, [book(threeNights), { content: "Booked." }]);

  const holds = (await listTimeline(db, taskId)).filter(
    (event) => event.kind === "write_intent" && event.operation === "hold_room",
  );
  expect(holds.slice(0, 3)).toMatchObject([
    { from: null, to: "PREPARED", parameters: { customerId: "C1", ...booking }, turn: 2 },
    { from: "PREPARED", to: "PREPARED", parameters: { customerId: "C1", ...threeNights }, turn: 3 },
    { from: "PREPARED", to: "SENT", parameters: { customerId: "C1", ...threeNights }, turn: 3 },
  ]);
});

test("a confirmation request the customer answered with something else goes to assess as unanswered, and reconfirm voids it", async () => {
  const rooms = roomPackage({ disposition: { kind: "reconfirm", reason: rateChanged } });
  const taskId = await taskWithMessage(db, "book R7 for two nights");
  await runTurnWith(rooms.businessPackage, [lookUpRate, askToConfirm(booking)]);
  const request = (await listUserVisibleMessages(db, taskId)).at(-1);
  await postCustomerMessage(db, taskId, "is breakfast included?");
  const crash = new Error("executor dropped after a read");
  await expect(
    runTurnWith(rooms.businessPackage, [lookUpRate], {
      ...shortLease,
      onFaultPoint() {
        throw crash;
      },
    }),
  ).rejects.toThrow(crash);
  await sweepUntilExpired(db, taskId);
  rooms.rates.R7 = 120;

  await runTurnWith(rooms.businessPackage, [{ content: "The rate went up." }]);

  expect(rooms.assessed).toEqual([
    {
      customerId: "C1",
      changes: [rateChange],
      writeIntents: [],
      confirmation: undefined,
      unansweredConfirmation: { tool: "book_room", parameters: booking },
    },
  ]);
  await expect(
    postCustomerMessage(db, taskId, "yes", { confirms: request?.seq ?? 0 }),
  ).rejects.toThrow(ConfirmationNotPendingError);
});

const requestFor = (parameters: unknown) => ({
  name: "request_confirmation",
  arguments: { tool: "book_room", parameters, message: "Book R7?" },
});

test.each([
  {
    decided: "a request after a question",
    calls: [
      { name: "ask_user", arguments: { question: "Which nights?", slot: "nights" } },
      requestFor({ ...booking, guest: "ada" }),
    ],
    unexecuted: { tool: "book_room", parameters: { ...booking, guest: "ADA" } },
    outputs: ["WITHHELD_FROM_CUSTOMER", "WITHHELD_FROM_CUSTOMER"],
  },
  {
    decided: "a request that does not parse",
    calls: [requestFor({ roomId: 7 })],
    unexecuted: undefined,
    outputs: ["INVALID_ARGUMENTS"],
  },
  {
    decided: "the write itself",
    calls: [{ name: "book_room", arguments: booking }],
    unexecuted: undefined,
    outputs: ["CONFIRMATION_REQUIRED"],
  },
])(
  "assess sees the confirmation request the last model step left unexecuted, normalized, when it decided $decided",
  async ({ calls, unexecuted, outputs }) => {
    const rooms = roomPackage({
      disposition: { kind: "reconfirm", reason: rateChanged },
      tool: {
        normalize: ({ guest, ...rest }) =>
          guest === undefined ? rest : { ...rest, guest: guest.toUpperCase() },
      },
    });
    const taskId = await taskWithMessage(db, "book R7 for two nights");
    const crash = new Error("executor dropped after a read");
    let reads = 0;
    await expect(
      runTurnWith(
        rooms.businessPackage,
        [lookUpRate, { toolCalls: [...lookUpRate.toolCalls, ...calls] }],
        {
          ...shortLease,
          onFaultPoint() {
            reads += 1;
            if (reads === 2) {
              throw crash;
            }
          },
        },
      ),
    ).rejects.toThrow(crash);
    await sweepUntilExpired(db, taskId);
    rooms.rates.R7 = 120;

    const peer = await runTurnWith(rooms.businessPackage, [{ content: "The rate went up." }]);

    expect(rooms.assessed).toHaveLength(1);
    expect(rooms.assessed[0]?.unexecutedConfirmation).toEqual(unexecuted);
    const messages = peer.model.requests[0]?.messages ?? [];
    expect(
      messages
        .slice(-1 - outputs.length, -1)
        .map(({ content }) => JSON.parse(content ?? "null").error.code),
    ).toEqual(outputs);
    expect(parsedNotice(messages.at(-1))).toEqual(notice("reconfirm", rateChanged));
    expect(
      (await listUserVisibleMessages(db, taskId)).filter(({ role }) => role === "agent"),
    ).toMatchObject([{ content: "The rate went up." }]);
  },
);

test("stop cancels the writes not yet sent and invalidates the confirmation: the model is told, and nothing is ever written", async () => {
  const stopped = { code: "ROOM_WITHDRAWN", message: "The room is no longer offered" };
  const rooms = roomPackage({ disposition: { kind: "stop", reason: stopped } });
  const taskId = await droppedWhileBooking(rooms.businessPackage, "after_prepared");
  rooms.rates.R7 = 120;

  const peer = await runTurnWith(rooms.businessPackage, [{ content: "Sorry, R7 is gone." }]);

  expect(peer.outcome).toEqual({ taskId, result: "waiting_user" });
  expect(parsedNotice(peer.model.requests[0]?.messages.at(-1))).toEqual(notice("stop", stopped));
  expect((await listWriteIntents(db, taskId)).map((intent) => intent.state)).toEqual(["CANCELLED"]);

  await postCustomerMessage(db, taskId, "try again");
  await runTurnWith(rooms.businessPackage, [askToConfirm(booking)]);
  await confirmLatest(taskId);
  const retried = await runTurnWith(rooms.businessPackage, [book(), { content: "Not booked." }]);

  expect(lastToolResult(retried.model.requests[1])).toEqual({
    error: { code: "WRITE_CANCELLED", message: expect.any(String), operation: "hold_room" },
  });
  expect(rooms.service.sent).toEqual([]);
});

test("handoff hands the task to a human at once: no more model calls or writes", async () => {
  const handoff = { code: "ROOM_WITHDRAWN_AFTER_HOLD", message: "Held, then withdrawn" };
  const rooms = roomPackage({ disposition: { kind: "handoff", reason: handoff } });
  const taskId = await droppedWhileBooking(rooms.businessPackage, "after_write_confirmed");
  rooms.rates.R7 = 120;

  const peer = await runTurnWith(rooms.businessPackage, []);

  expect(peer.outcome).toEqual({ taskId, result: "handed_off" });
  expect(peer.model.requests).toEqual([]);
  expect(rooms.assessed[0]?.writeIntents.map((intent) => intent.state)).toEqual(["CONFIRMED"]);
  expect(rooms.service.sent.map((write) => write.operation)).toEqual(["hold_room"]);
  expect(await getTask(db, taskId)).toMatchObject({
    state: "HANDED_OFF",
    handoffReason: "RECHECK_HANDOFF",
  });
  expect(await listRechecks(db, taskId)).toMatchObject([
    { disposition: "handoff", reason: handoff },
  ]);
  expect(await getHandoff(db, taskId)).toMatchObject({
    info: {
      reason: "RECHECK_HANDOFF",
      trigger: "LEASE_EXPIRED",
      detail: handoff,
      writeIntents: [{ operation: "hold_room", state: "CONFIRMED", tookEffect: true }],
    },
    summary: expect.stringContaining("ROOM_WITHDRAWN_AFTER_HOLD：Held, then withdrawn"),
  });
});

test("a change assess takes as continue, or a change without an assess hook, adds nothing to the model's context", async () => {
  for (const rooms of [roomPackage(), roomPackage({ withAssess: false })]) {
    const taskId = await droppedWhileBooking(rooms.businessPackage, "after_prepared");
    rooms.rates.R7 = 120;

    const peer = await runTurnWith(rooms.businessPackage, [{ content: "Booked." }]);

    expect(peer.outcome).toEqual({ taskId, result: "waiting_user" });
    expect(systemMessagesAfterTheFirst(peer.model.requests[0])).toEqual([]);
    expect(await listRechecks(db, taskId)).toMatchObject([
      { disposition: "continue", changes: [rateChange] },
    ]);
  }
});

test("assess sees the writes as verification settled them: the recheck comes after verification", async () => {
  const rooms = roomPackage({ delivery: lostHold });
  await droppedWhileBooking(rooms.businessPackage, "after_unknown");
  rooms.rates.R7 = 120;

  await runTurnWith(rooms.businessPackage, [{ content: "Booked." }], {
    writeDeadlineMs: 0,
    verificationMarginMs: 0,
  });

  expect(rooms.assessed[0]?.writeIntents.map((intent) => intent.state)).toEqual(["VERIFIED_DONE"]);
});

test("the no_recheck arm goes on with the old read results: nothing is read again or assessed", async () => {
  const rooms = roomPackage({ disposition: { kind: "stop", reason: rateChanged } });
  const taskId = await droppedWhileBooking(rooms.businessPackage, "after_prepared", {
    arm: "no_recheck",
  });
  rooms.rates.R7 = 120;

  const peer = await runTurnWith(rooms.businessPackage, [{ content: "Booked." }]);

  expect(peer.outcome).toEqual({ taskId, result: "waiting_user" });
  expect(rooms.rateLookups).toEqual(["R7"]);
  expect(rooms.assessed).toEqual([]);
  expect(await listRechecks(db, taskId)).toEqual([]);
  expect((await listWriteIntents(db, taskId)).map((intent) => intent.state)).toEqual([
    "CONFIRMED",
    "CONFIRMED",
  ]);
});

test("a later turn without a takeover rechecks nothing", async () => {
  const rooms = roomPackage();
  const task = await createTask(db, { customerId: "C1" });
  await postCustomerMessage(db, task.id, "rate of R7?");
  await runTurnWith(rooms.businessPackage, [lookUpRate, { content: "100." }]);
  await postCustomerMessage(db, task.id, "thanks");

  await runTurnWith(rooms.businessPackage, [{ content: "You're welcome." }]);

  expect(rooms.rateLookups).toEqual(["R7"]);
  expect(await listRechecks(db, task.id)).toEqual([]);
});

test("a write verified absent takes the parameters the customer confirms again after reconfirm, and goes out under its original operation ID", async () => {
  const rooms = roomPackage({
    disposition: { kind: "reconfirm", reason: rateChanged },
    delivery: (operation, n) => (operation === "hold_room" && n === 1 ? "hang" : "answer"),
  });
  const taskId = await droppedWhileBooking(rooms.businessPackage, "after_unknown", {
    retryPolicy: { ...defaultRetryPolicy, requestTimeoutMs: 200 },
  });
  rooms.rates.R7 = 120;

  const threeNights = { roomId: "R7", nights: 3 };
  await runTurnWith(rooms.businessPackage, [askToConfirm(threeNights)], {
    verificationMarginMs: 0,
  });

  const [absent] = await listWriteIntents(db, taskId);
  expect(absent).toMatchObject({ state: "VERIFIED_ABSENT", parameters: { nights: 2 } });
  expect(rooms.assessed[0]?.writeIntents.map((intent) => intent.state)).toEqual([
    "VERIFIED_ABSENT",
  ]);

  await confirmLatest(taskId);
  await runTurnWith(rooms.businessPackage, [book(threeNights), { content: "Booked." }]);

  const [first, again] = rooms.service.sent;
  expect(first).toMatchObject({ operation: "hold_room", parameters: { nights: 2 } });
  expect(again).toMatchObject({
    operation: "hold_room",
    operationId: first?.operationId,
    parameters: { customerId: "C1", ...threeNights },
  });
  expect((await listWriteIntents(db, taskId)).map((intent) => intent.state)).toEqual([
    "CONFIRMED",
    "CONFIRMED",
  ]);
});

test("under no_verify, stop also cancels a write whose outcome is unknown, so it is not sent again", async () => {
  const stopped = { code: "ROOM_WITHDRAWN", message: "The room is no longer offered" };
  const rooms = roomPackage({ disposition: { kind: "stop", reason: stopped }, delivery: lostHold });
  const taskId = await droppedWhileBooking(rooms.businessPackage, "after_unknown", {
    arm: "no_verify",
  });
  rooms.rates.R7 = 120;

  const peer = await runTurnWith(rooms.businessPackage, [{ content: "Sorry, R7 is gone." }]);

  expect(peer.outcome).toEqual({ taskId, result: "waiting_user" });
  expect(rooms.assessed[0]?.writeIntents.map((intent) => intent.state)).toEqual(["UNKNOWN"]);
  expect((await listWriteIntents(db, taskId)).map((intent) => intent.state)).toEqual(["CANCELLED"]);
  expect(rooms.service.sent.map((write) => write.operation)).toEqual(["hold_room"]);
  expect(rooms.service.verifications).toEqual([]);
});
