import { getEventListeners } from "node:events";
import { setImmediate as afterMicrotasks, setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from "vitest";
import { z } from "zod";
import {
  type BusinessPackage,
  createExecutor,
  createScriptedModel,
  defineReadTool,
  defineWriteTool,
  type ExecutionDb,
  type ExecutorOptions,
  LeaseLostError,
  listLeaseEvents,
  listTimeline,
  listUserVisibleMessages,
  listWriteIntents,
  type ReadToolDeclaration,
  readStepLog,
  type ScriptedToolCall,
  type ToolOutcome,
  type WriteOperationDeclaration,
  type WriteToolDeclaration,
} from "./index.ts";
import {
  type ExecutionTestDatabase,
  lastToolResult,
  startExecutionTestDatabase,
  taskWithMessage,
} from "./testing.ts";
import { withinTimeLimit } from "./time-limit.ts";

let database: ExecutionTestDatabase;
let db: ExecutionDb;

beforeAll(async () => {
  database = await startExecutionTestDatabase();
  db = database.db;
});

afterAll(async () => {
  await database.close();
});

interface PackageCalls {
  run: ReadToolDeclaration["run"];
  send: WriteOperationDeclaration["send"];
  verify: WriteOperationDeclaration["verify"];
  confirmationFields: NonNullable<WriteToolDeclaration["confirmationFields"]>;
}

function roomPackage(calls: Partial<PackageCalls>): BusinessPackage {
  const parameters = z.object({ roomId: z.string() });
  const { confirmationFields } = calls;
  return {
    systemPrompt: "You book rooms.",
    tools: [
      defineReadTool({
        kind: "read",
        name: "look_up_room",
        description: "One room",
        parameters,
        volatility: "stable",
        run: calls.run ?? (async () => ({ ok: true, value: "free" })),
      }),
      defineWriteTool({
        kind: "write",
        name: "book_room",
        description: "Hold a room",
        parameters,
        requiresConfirmation: confirmationFields !== undefined,
        ...(confirmationFields === undefined ? {} : { confirmationFields }),
        identity: ({ roomId }) => ({ roomId }),
        operations: [
          {
            name: "hold_room",
            parameters: (booking) => booking,
            send: calls.send ?? (async () => ({ status: "unknown" })),
            verify: calls.verify ?? (async () => ({ status: "absent" })),
          },
        ],
      }),
    ],
  };
}

const room = { roomId: "R7" };
const lookUpRoom = { name: "look_up_room", arguments: room };
const bookRoom = { name: "book_room", arguments: room };
const askToConfirm = {
  name: "request_confirmation",
  arguments: { tool: "book_room", parameters: room, message: "Book R7?" },
};

const quickWrites = {
  writeDeadlineMs: 100,
  verificationMarginMs: 0,
  verificationRetryDelaysMs: [10],
};

async function startTurn(
  calls: Partial<PackageCalls>,
  toolCall: ScriptedToolCall,
  requestTimeoutMs: number,
  options: Partial<ExecutorOptions> = {},
) {
  const taskId = await taskWithMessage(db, "book R7", {
    retryPolicy: { maxAttempts: 2, initialBackoffMs: 10, requestTimeoutMs },
  });
  const model = createScriptedModel([{ toolCalls: [toolCall] }, { content: "Done." }]);
  const executor = createExecutor({
    db,
    owner: "executor-1",
    businessPackage: roomPackage(calls),
    model,
    ...quickWrites,
    ...options,
  });
  return { taskId, model, turn: executor.runOnce() };
}

function deafCall<Answer>(answers: { late: Answer; next: Answer }) {
  const held = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  return {
    signals,
    async call(signal: AbortSignal): Promise<Answer> {
      signals.push(signal);
      if (signals.length > 1) {
        return answers.next;
      }
      await held.promise;
      return answers.late;
    },
    end(ending: LateEnding) {
      if (ending === "answer") {
        held.resolve();
      } else {
        held.reject(new Error("the abandoned call failed"));
      }
    },
  };
}

type LateEnding = "answer" | "failure";
const lateEndings: LateEnding[] = ["answer", "failure"];

function watchUnhandledRejections(): unknown[] {
  const unhandled: unknown[] = [];
  const note = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", note);
  onTestFinished(() => {
    process.off("unhandledRejection", note);
  });
  return unhandled;
}

async function recordOf(taskId: string) {
  return {
    steps: await readStepLog(db, taskId),
    intents: await listWriteIntents(db, taskId),
    messages: await listUserVisibleMessages(db, taskId),
    timeline: await listTimeline(db, taskId),
  };
}

async function expectNothingToComeOf(
  ending: LateEnding,
  deaf: { signals: AbortSignal[]; end(ending: LateEnding): void },
  taskId: string,
) {
  const unhandled = watchUnhandledRejections();
  const [abandoned] = deaf.signals;
  expect(abandoned?.reason).toMatchObject({ name: "TimeoutError" });
  const before = await recordOf(taskId);
  deaf.end(ending);
  await afterMicrotasks();
  expect(await recordOf(taskId)).toEqual(before);
  expect(unhandled).toEqual([]);
}

async function writeIntentStates(taskId: string): Promise<string[]> {
  return (await listTimeline(db, taskId)).flatMap((event) =>
    event.kind === "write_intent" ? [event.to] : [],
  );
}

test.each(lateEndings)(
  "a read that ignores its abort signal is made again at the limit, and its late %s is ignored",
  async (ending) => {
    const deaf = deafCall<ToolOutcome>({
      late: { ok: true, value: "taken" },
      next: { ok: true, value: "free" },
    });

    const { taskId, model, turn } = await startTurn(
      { run: (_parameters, { signal }) => deaf.call(signal) },
      lookUpRoom,
      100,
    );

    expect(await turn).toEqual({ taskId, result: "waiting_user" });
    expect(deaf.signals).toHaveLength(2);
    expect(lastToolResult(model.requests[1])).toBe("free");
    await expectNothingToComeOf(ending, deaf, taskId);
  },
);

test("a read that ignores its abort signal at every attempt leaves the task waiting for the business service", async () => {
  let asked = 0;
  const run = () => {
    asked += 1;
    return new Promise<never>(() => {});
  };

  const { taskId, turn } = await startTurn({ run }, lookUpRoom, 50);

  expect(await turn).toEqual({ taskId, result: "waiting_external" });
  expect(asked).toBe(2);
});

test.each(lateEndings)(
  "a send that ignores its abort signal is of unknown outcome at the limit and is verified before it goes out again, and its late %s is ignored",
  async (ending) => {
    const deaf = deafCall({
      late: { status: "done" as const, result: "late hold" },
      next: { status: "done" as const, result: "hold" },
    });

    const { taskId, turn } = await startTurn(
      { send: ({ signal }) => deaf.call(signal) },
      bookRoom,
      100,
    );

    expect(await turn).toEqual({ taskId, result: "waiting_user" });
    expect(deaf.signals).toHaveLength(2);
    expect(await writeIntentStates(taskId)).toEqual([
      "PREPARED",
      "SENT",
      "UNKNOWN",
      "VERIFIED_ABSENT",
      "PREPARED",
      "SENT",
      "CONFIRMED",
    ]);
    expect(await listWriteIntents(db, taskId)).toMatchObject([{ result: "hold" }]);
    await expectNothingToComeOf(ending, deaf, taskId);
  },
);

test("a send that answers its own abort by calling itself unavailable is still of unknown outcome", async () => {
  const send: PackageCalls["send"] = ({ signal }) =>
    new Promise((resolve) => {
      const error = { code: "SERVICE_UNAVAILABLE", message: "gave up" };
      signal.addEventListener("abort", () => resolve({ status: "unavailable", error }));
    });
  const verify: PackageCalls["verify"] = async () => ({ status: "done", result: "hold" });

  const { taskId, turn } = await startTurn({ send, verify }, bookRoom, 50);

  expect(await turn).toEqual({ taskId, result: "waiting_user" });
  expect(await writeIntentStates(taskId)).toEqual(["PREPARED", "SENT", "UNKNOWN", "VERIFIED_DONE"]);
});

test.each(lateEndings)(
  "a verification that ignores its abort signal is asked again at the limit, and its late %s is ignored",
  async (ending) => {
    const deaf = deafCall({
      late: { status: "absent" as const },
      next: { status: "done" as const, result: "hold" },
    });

    const { taskId, turn } = await startTurn(
      { verify: ({ signal }) => deaf.call(signal) },
      bookRoom,
      100,
    );

    expect(await turn).toEqual({ taskId, result: "waiting_user" });
    expect(deaf.signals).toHaveLength(2);
    expect(await writeIntentStates(taskId)).toEqual([
      "PREPARED",
      "SENT",
      "UNKNOWN",
      "VERIFIED_DONE",
    ]);
    await expectNothingToComeOf(ending, deaf, taskId);
  },
);

test.each(lateEndings)(
  "when the display fields ignore their abort signal, the customer is asked at the limit with the parameters as written, and their late %s is ignored",
  async (ending) => {
    const lateFields = [{ label: "Room", value: "Seaview" }];
    const deaf = deafCall({ late: lateFields, next: lateFields });

    const { taskId, turn } = await startTurn(
      { confirmationFields: (_parameters, { signal }) => deaf.call(signal) },
      askToConfirm,
      100,
    );

    expect(await turn).toEqual({ taskId, result: "waiting_user" });
    expect(deaf.signals).toHaveLength(1);
    expect((await listUserVisibleMessages(db, taskId)).at(-1)?.payload).toMatchObject({
      kind: "confirmation_request",
      fields: [{ label: "roomId", value: "R7" }],
    });
    await expectNothingToComeOf(ending, deaf, taskId);
  },
);

const longLimitMs = 60_000;
const losingItsLease = { leaseSeconds: 1, heartbeatIntervalMs: 1200 };

type NeverAnswering = (signal: AbortSignal) => Promise<never>;

test.each<{
  name: string;
  toolCall: ScriptedToolCall;
  callsWith(never: NeverAnswering): Partial<PackageCalls>;
}>([
  {
    name: "read",
    toolCall: lookUpRoom,
    callsWith: (never) => ({ run: (_parameters, { signal }) => never(signal) }),
  },
  {
    name: "verification",
    toolCall: bookRoom,
    callsWith: (never) => ({ verify: ({ signal }) => never(signal) }),
  },
  {
    name: "call for display fields",
    toolCall: askToConfirm,
    callsWith: (never) => ({ confirmationFields: (_parameters, { signal }) => never(signal) }),
  },
])(
  "a $name that ignores its abort signal is abandoned as soon as the lease is lost, long before its limit",
  async ({ toolCall, callsWith }) => {
    const signals: AbortSignal[] = [];
    const calls = callsWith((signal) => {
      signals.push(signal);
      return new Promise(() => {});
    });

    const { taskId, turn } = await startTurn(calls, toolCall, longLimitMs, losingItsLease);

    expect(await turn).toEqual({ taskId, result: "lease_lost" });
    expect(signals.map((signal) => signal.reason)).toEqual([expect.any(LeaseLostError)]);
    expect((await listLeaseEvents(db, taskId)).map((event) => event.kind)).toEqual(["claimed"]);
  },
);

test("a send in flight when the lease is lost is neither aborted nor abandoned: its answer is awaited and the checkpoint after it is fenced off", async () => {
  const abortedAtAnswer: boolean[] = [];
  const send: PackageCalls["send"] = async ({ signal }) => {
    await sleep(losingItsLease.heartbeatIntervalMs + 500);
    abortedAtAnswer.push(signal.aborted);
    return { status: "done", result: "hold" };
  };

  const { taskId, turn } = await startTurn({ send }, bookRoom, longLimitMs, losingItsLease);

  expect(await turn).toEqual({ taskId, result: "lease_lost" });
  expect(abortedAtAnswer).toEqual([false]);
  expect((await listLeaseEvents(db, taskId)).map((event) => event.kind)).toEqual([
    "claimed",
    "fenced",
  ]);
  expect(await writeIntentStates(taskId)).toEqual(["PREPARED", "SENT"]);
});

const leaseLost = new LeaseLostError("T1");

test.each<{ ending: string; call(lease: AbortController): Promise<string> }>([
  { ending: "is answered", call: async () => "answer" },
  {
    ending: "fails",
    call: async () => {
      throw new Error("failed");
    },
  },
  {
    ending: "throws before it returns a promise",
    call: () => {
      throw new Error("failed at once");
    },
  },
  {
    ending: "reaches its limit",
    call: () => {
      vi.advanceTimersByTime(longLimitMs);
      return new Promise(() => {});
    },
  },
  {
    ending: "outlives the lease",
    call: (lease) => {
      lease.abort(leaseLost);
      return new Promise(() => {});
    },
  },
])(
  "a call that $ending leaves no timer running and nothing listening for the loss of the lease",
  async ({ call }) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const lease = new AbortController();

    await withinTimeLimit(
      { limitMs: longLimitMs, leaseSignal: lease.signal },
      () => call(lease),
      () => "timed out",
    ).catch(() => {});

    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(lease.signal, "abort")).toEqual([]);
  },
);

test("a call made after the lease was lost never reaches the business package", async () => {
  let called = false;

  const answer = withinTimeLimit(
    { limitMs: longLimitMs, leaseSignal: AbortSignal.abort(leaseLost) },
    async () => {
      called = true;
    },
    () => {},
  );

  await expect(answer).rejects.toBe(leaseLost);
  expect(called).toBe(false);
});

test("losing the lease during a call is thrown as such, never handled as a timeout", async () => {
  const lease = new AbortController();
  let timedOut = false;

  const answer = withinTimeLimit(
    { limitMs: longLimitMs, leaseSignal: lease.signal },
    () => new Promise<never>(() => {}),
    () => {
      timedOut = true;
    },
  );
  lease.abort(leaseLost);

  await expect(answer).rejects.toBe(leaseLost);
  expect(timedOut).toBe(false);
});

test("the caller is told of the timeout by the reason the call was aborted with", async () => {
  const signals: AbortSignal[] = [];

  const reason = await withinTimeLimit(
    { limitMs: 1, leaseSignal: "ignored" },
    (signal) => {
      signals.push(signal);
      return new Promise<never>(() => {});
    },
    (timeout) => timeout,
  );

  expect(reason).toMatchObject({ name: "TimeoutError", message: "No answer within 1 ms" });
  expect(signals[0]?.reason).toBe(reason);
});
