import { afterAll, beforeAll, expect, test } from "vitest";
import { z } from "zod";
import {
  type BusinessPackage,
  createExecutor,
  createScriptedModel,
  defineReadTool,
  type ExecutionDb,
  type ExecutorOptions,
  listTimeline,
  listUserVisibleMessages,
  postCustomerMessage,
  type ScriptedStep,
  type TimelineEvent,
} from "./index.ts";
import {
  bookingService,
  type ExecutionTestDatabase,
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

const rateWithdrawn = { code: "ROOM_WITHDRAWN_AFTER_HOLD", message: "Held, then withdrawn" };

function roomPackage(rates: Record<string, number>): BusinessPackage {
  const service = bookingService();
  return {
    ...service.businessPackage,
    tools: [
      defineReadTool({
        kind: "read",
        name: "look_up_rate",
        description: "Nightly rate of one room",
        parameters: z.object({ roomId: z.string() }),
        volatility: "volatile",
        async run({ roomId }) {
          return { ok: true, value: { roomId, rate: rates[roomId] } };
        },
      }),
      ...service.businessPackage.tools,
    ],
    assess: () => ({ kind: "handoff", reason: rateWithdrawn }),
  };
}

const booking = { roomId: "R7", nights: 2 };

async function runTurn(
  businessPackage: BusinessPackage,
  script: ScriptedStep[],
  options: Partial<ExecutorOptions> & { owner: string },
) {
  const model = createScriptedModel(script);
  return createExecutor({ db, businessPackage, model, ...options }).runOnce();
}

function line(event: TimelineEvent): string {
  return `t${event.turn} ${happening(event)}`;
}

function happening(event: TimelineEvent): string {
  switch (event.kind) {
    case "model_step":
    case "tool_step":
      return `${event.kind} ${event.seq}`;
    case "write_intent":
      return `${event.operation} ${event.from ?? "-"} -> ${event.to}`;
    case "lease":
      return `${event.event} v${event.version} ${event.owner}`;
    case "recheck":
      return `recheck ${event.disposition}`;
    case "handoff":
      return `handoff ${event.info.reason}`;
  }
}

test("a task's timeline lists, in database time order, its steps, each write intent state change, its lease events, the recheck with its disposition, and the handoff", async () => {
  const rates: Record<string, number> = { R7: 100 };
  const rooms = roomPackage(rates);
  const taskId = await taskWithMessage(db, "book R7 for two nights");
  await runTurn(
    rooms,
    [
      { toolCalls: [{ name: "look_up_rate", arguments: { roomId: "R7" } }] },
      {
        toolCalls: [
          {
            name: "request_confirmation",
            arguments: { tool: "book_room", parameters: booking, message: "Book R7?" },
          },
        ],
      },
    ],
    { owner: "executor-1" },
  );
  const request = (await listUserVisibleMessages(db, taskId)).at(-1);
  await postCustomerMessage(db, taskId, "yes", { confirms: request?.seq ?? -1 });
  const crash = new Error("executor dropped after the hold");
  await expect(
    runTurn(rooms, [{ toolCalls: [{ name: "book_room", arguments: booking }] }], {
      owner: "executor-1",
      leaseSeconds: 0.5,
      heartbeatIntervalMs: 100,
      writeDeadlineMs: 0,
      onFaultPoint(point) {
        if (point.name === "after_write_confirmed") {
          throw crash;
        }
      },
    }),
  ).rejects.toThrow(crash);
  await sweepUntilExpired(db, taskId);
  rates.R7 = 120;

  expect(await runTurn(rooms, [], { owner: "executor-2" })).toEqual({
    taskId,
    result: "handed_off",
  });

  const timeline = await listTimeline(db, taskId);
  expect(timeline.map(line)).toEqual([
    "t1 claimed v1 executor-1",
    "t1 model_step 1",
    "t1 tool_step 2",
    "t1 model_step 3",
    "t1 tool_step 4",
    "t2 claimed v2 executor-1",
    "t2 model_step 5",
    "t2 hold_room - -> PREPARED",
    "t2 hold_room PREPARED -> SENT",
    "t2 hold_room SENT -> CONFIRMED",
    "t2 expired v2 executor-1",
    "t2 claimed v3 executor-2",
    "t2 rebuilt v3 executor-2",
    "t2 recheck handoff",
    "t2 handoff RECHECK_HANDOFF",
  ]);
  const times = timeline.map((event) => event.at.getTime());
  expect(times).toEqual([...times].sort((a, b) => a - b));
  expect(new Set(timeline.map((event) => event.id)).size).toBe(timeline.length);
  expect(timeline).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "tool_step",
        seq: 2,
        turn: 1,
        status: "ok",
        attempt: 1,
        tool: "look_up_rate",
        arguments: '{"roomId":"R7"}',
        output: { roomId: "R7", rate: 100 },
      }),
      expect.objectContaining({
        kind: "model_step",
        seq: 5,
        turn: 2,
        attempt: 2,
        content: null,
        toolCalls: [expect.objectContaining({ name: "book_room" })],
      }),
      expect.objectContaining({
        kind: "write_intent",
        tool: "book_room",
        operation: "hold_room",
        from: "SENT",
        to: "CONFIRMED",
        parameters: { customerId: "C1", ...booking },
        result: { holdId: expect.stringMatching(/^H-/) },
        error: null,
      }),
      expect.objectContaining({
        kind: "recheck",
        version: 3,
        turn: 2,
        reads: [{ seq: 2, tool: "look_up_rate", changed: true }],
        changes: [expect.objectContaining({ tool: "look_up_rate" })],
        disposition: "handoff",
        reason: rateWithdrawn,
      }),
      expect.objectContaining({
        kind: "handoff",
        info: expect.objectContaining({
          reason: "RECHECK_HANDOFF",
          trigger: "LEASE_EXPIRED",
          writeIntents: [expect.objectContaining({ operation: "hold_room", tookEffect: true })],
        }),
        summary: expect.stringContaining("ROOM_WITHDRAWN_AFTER_HOLD"),
      }),
    ]),
  );
});

test("a stalled owner's rejected checkpoint shows on the timeline as its lease being fenced", async () => {
  const taskId = await taskWithMessage(db, "hi");
  let release!: () => void;
  let entered!: () => void;
  const inside = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const noTools: BusinessPackage = { systemPrompt: "", tools: [] };
  const stalledTurn = runTurn(
    noTools,
    [
      async () => {
        entered();
        await released;
        return { content: "stale reply" };
      },
    ],
    { owner: "executor-1", leaseSeconds: 0.5, heartbeatIntervalMs: 60_000 },
  );
  await inside;
  await sweepUntilExpired(db, taskId);
  expect(await runTurn(noTools, [{ content: "peer reply" }], { owner: "executor-2" })).toEqual({
    taskId,
    result: "waiting_user",
  });

  release();
  expect(await stalledTurn).toEqual({ taskId, result: "lease_lost" });

  expect((await listTimeline(db, taskId)).map(line)).toEqual([
    "t1 claimed v1 executor-1",
    "t1 expired v1 executor-1",
    "t1 claimed v2 executor-2",
    "t1 rebuilt v2 executor-2",
    "t1 recheck continue",
    "t1 resumed v2 executor-2",
    "t1 model_step 1",
    "t1 fenced v1 executor-1",
  ]);
});
