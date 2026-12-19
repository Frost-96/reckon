import { afterAll, beforeAll, expect, test, vi } from "vitest";
import {
  type BusinessPackage,
  createExecutor,
  createScriptedModel,
  type ExecutionDb,
  type ExecutorOptions,
  getTask,
  isTakenOver,
  listLeaseEvents,
  listUserVisibleMessages,
  postCustomerMessage,
  readStepLog,
  type ScriptedStep,
} from "./index.ts";
import {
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

const noTools: BusinessPackage = { systemPrompt: "You are a test agent.", tools: [] };

function executor(script: ScriptedStep[], options: Partial<ExecutorOptions> = {}) {
  return createExecutor({
    db,
    owner: "executor-1",
    businessPackage: noTools,
    model: createScriptedModel(script),
    ...options,
  });
}

function heldStep(response: { content: string } = { content: "ok" }) {
  let entered!: () => void;
  let release!: () => void;
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const step: ScriptedStep = async () => {
    entered();
    await released;
    return response;
  };
  return { step, entered: enteredPromise, release };
}

test("a claim records the owner, bumps the version and sets the lease on the database clock", async () => {
  const taskId = await taskWithMessage(db, "hi");
  const held = heldStep();

  const turn = executor([held.step], { leaseSeconds: 10 }).runOnce();
  await held.entered;
  const claimed = await getTask(db, taskId);
  held.release();
  await turn;

  expect(claimed).toMatchObject({ state: "RUNNING", owner: "executor-1", version: 1 });
  expect(Number(claimed?.leaseUntil) - Number(claimed?.updatedAt)).toBe(10_000);

  await postCustomerMessage(db, taskId, "again");
  await executor([{ content: "ok" }], { owner: "executor-2" }).runOnce();
  expect(await getTask(db, taskId)).toMatchObject({
    state: "WAITING_USER",
    owner: null,
    leaseUntil: null,
    version: 2,
  });
});

test("heartbeats keep renewing the lease while a step is still running", async () => {
  const taskId = await taskWithMessage(db, "slow one");
  const held = heldStep();

  const turn = executor([held.step], { leaseSeconds: 1, heartbeatIntervalMs: 100 }).runOnce();
  await held.entered;
  const initialLeaseUntil = Number((await getTask(db, taskId))?.leaseUntil);
  await vi.waitFor(
    async () => {
      const leaseUntil = Number((await getTask(db, taskId))?.leaseUntil);
      expect(leaseUntil).toBeGreaterThan(initialLeaseUntil + 1000);
    },
    { timeout: 3000, interval: 50 },
  );
  held.release();

  expect(await turn).toEqual({ taskId, result: "waiting_user" });
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(await getTask(db, taskId)).toMatchObject({ state: "WAITING_USER", leaseUntil: null });
});

function blockEventLoop(ms: number) {
  const until = Date.now() + ms;
  while (Date.now() < until) {}
}

test("one executor takes the lease duration and heartbeat of each run it serves from that run's config", async () => {
  const shortLease = await taskWithMessage(db, "short", {
    lease: { seconds: 0.5, heartbeatIntervalMs: 100 },
  });
  const longLease = await taskWithMessage(db, "long", {
    lease: { seconds: 1.5, heartbeatIntervalMs: 100 },
  });
  const heldThenBlocked: ScriptedStep = async () => {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    blockEventLoop(1000);
    return { content: "ok" };
  };
  const worker = executor([heldThenBlocked, heldThenBlocked], {
    leaseSeconds: 30,
    heartbeatIntervalMs: 60_000,
  });

  expect(await worker.runOnce()).toEqual({ taskId: shortLease, result: "lease_lost" });
  await sweepUntilExpired(db, shortLease);
  expect(await worker.runOnce()).toEqual({ taskId: longLease, result: "waiting_user" });
  expect(await executor([{ content: "ok" }], { owner: "executor-2" }).runOnce()).toEqual({
    taskId: shortLease,
    result: "waiting_user",
  });

  const shortLeaseEvents = (await listLeaseEvents(db, shortLease)).filter(
    ({ kind }) => kind !== "fenced",
  );
  expect(shortLeaseEvents.map(({ kind }) => kind)).toEqual([
    "claimed",
    "expired",
    "claimed",
    "rebuilt",
    "resumed",
  ]);
  expect((await listLeaseEvents(db, longLease)).map(({ kind }) => kind)).toEqual(["claimed"]);
}, 15_000);

test("a run whose heartbeat would not come round before its lease ran out is refused", async () => {
  await expect(
    taskWithMessage(db, "hi", { lease: { seconds: 1, heartbeatIntervalMs: 1000 } }),
  ).rejects.toThrow(/heartbeat/);
});

test("a checkpoint under a version that has moved on is rejected as a whole", async () => {
  const taskId = await taskWithMessage(db, "hi");
  const stale = heldStep({ content: "stale reply" });
  const staleTurn = executor([stale.step], {
    leaseSeconds: 1,
    heartbeatIntervalMs: 60_000,
  }).runOnce();
  await stale.entered;
  await sweepUntilExpired(db, taskId);

  const current = heldStep({ content: "current reply" });
  const currentTurn = executor([current.step]).runOnce();
  await current.entered;
  stale.release();
  expect(await staleTurn).toEqual({ taskId, result: "lease_lost" });
  current.release();
  expect(await currentTurn).toEqual({ taskId, result: "waiting_user" });

  expect(await readStepLog(db, taskId)).toMatchObject([{ kind: "model", attempt: 2 }]);
  expect(await listUserVisibleMessages(db, taskId)).toMatchObject([
    { role: "customer" },
    { role: "agent", content: "current reply" },
  ]);
});

test("a stalled owner is taken over only once a peer has claimed the task after it, and its next checkpoint is recorded as fenced", async () => {
  const taskId = await taskWithMessage(db, "hi");
  const stalled = heldStep({ content: "stale reply" });
  const stalledTurn = executor([stalled.step], {
    leaseSeconds: 0.5,
    heartbeatIntervalMs: 60_000,
  }).runOnce();
  await stalled.entered;
  const stalledOwner = { taskId, owner: "executor-1" };
  expect(await isTakenOver(db, stalledOwner)).toBe(false);

  await sweepUntilExpired(db, taskId);
  expect(await isTakenOver(db, stalledOwner)).toBe(false);

  const peer = heldStep({ content: "peer reply" });
  const peerTurn = executor([peer.step], { owner: "executor-2" }).runOnce();
  await peer.entered;
  expect(await isTakenOver(db, stalledOwner)).toBe(true);
  expect(await isTakenOver(db, { taskId, owner: "executor-2" })).toBe(false);

  stalled.release();
  expect(await stalledTurn).toEqual({ taskId, result: "lease_lost" });
  peer.release();
  expect(await peerTurn).toEqual({ taskId, result: "waiting_user" });
  expect(
    (await listLeaseEvents(db, taskId)).map(({ kind, owner, version }) => [kind, owner, version]),
  ).toEqual([
    ["claimed", "executor-1", 1],
    ["expired", "executor-1", 1],
    ["claimed", "executor-2", 2],
    ["rebuilt", "executor-2", 2],
    ["resumed", "executor-2", 2],
    ["fenced", "executor-1", 1],
  ]);
});

test("a heartbeat that finds the lease gone abandons the step still in flight", async () => {
  const taskId = await taskWithMessage(db, "hi");
  let entered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const untilAborted: ScriptedStep = async (_request, { signal }) => {
    entered();
    await new Promise((resolve) => signal?.addEventListener("abort", resolve));
    return { content: "never sent" };
  };

  const turn = executor([untilAborted], {
    leaseSeconds: 0.5,
    heartbeatIntervalMs: 1500,
  }).runOnce();
  await enteredPromise;
  await sweepUntilExpired(db, taskId);
  const peer = heldStep({ content: "peer reply" });
  const peerTurn = executor([peer.step], { owner: "executor-2" }).runOnce();
  await peer.entered;

  expect(await turn).toEqual({ taskId, result: "lease_lost" });
  peer.release();
  expect(await peerTurn).toEqual({ taskId, result: "waiting_user" });
  expect(await readStepLog(db, taskId)).toMatchObject([{ kind: "model", attempt: 2 }]);
});

test("a checkpoint after the lease ran out on the database clock is rejected", async () => {
  const taskId = await taskWithMessage(db, "hi");
  const held = heldStep({ content: "late reply" });

  const turn = executor([held.step], { leaseSeconds: 1, heartbeatIntervalMs: 60_000 }).runOnce();
  await held.entered;
  await new Promise((resolve) => setTimeout(resolve, 1200));
  held.release();

  expect(await turn).toEqual({ taskId, result: "lease_lost" });
  expect(await readStepLog(db, taskId)).toEqual([]);
  expect(await listUserVisibleMessages(db, taskId)).toMatchObject([{ role: "customer" }]);
});

test("an executor holds at most one task's lease at a time", async () => {
  const firstTaskId = await taskWithMessage(db, "one");
  const secondTaskId = await taskWithMessage(db, "two");
  const held = heldStep();
  const worker = executor([held.step, { content: "ok" }]);

  const turns = Promise.all([worker.runOnce(), worker.runOnce()]);
  await held.entered;
  await new Promise((resolve) => setTimeout(resolve, 200));
  const secondWhileFirstRuns = await getTask(db, secondTaskId);
  held.release();

  expect(secondWhileFirstRuns?.state).toBe("READY");
  expect(await turns).toEqual([
    { taskId: firstTaskId, result: "waiting_user" },
    { taskId: secondTaskId, result: "waiting_user" },
  ]);
});

test("executors claiming side by side never take the same task", async () => {
  const taskIds = [];
  for (let i = 0; i < 6; i++) {
    taskIds.push(await taskWithMessage(db, `message ${i}`));
  }
  async function drain(owner: string): Promise<string[]> {
    const worker = executor(Array(taskIds.length).fill({ content: `from ${owner}` }), { owner });
    const claimed: string[] = [];
    for (let outcome = await worker.runOnce(); outcome; outcome = await worker.runOnce()) {
      claimed.push(outcome.taskId);
    }
    return claimed;
  }

  const [byA, byB] = await Promise.all([drain("executor-a"), drain("executor-b")]);

  expect([...byA, ...byB].sort()).toEqual([...taskIds].sort());
  for (const taskId of taskIds) {
    const replies = (await listUserVisibleMessages(db, taskId)).filter((m) => m.role === "agent");
    expect(replies).toHaveLength(1);
  }
});

test("a claim takes a READY task another claimer has locked by skipping it", async () => {
  const lockedTaskId = await taskWithMessage(db, "first");
  const nextTaskId = await taskWithMessage(db, "second");
  const competitor = await database.pool.connect();
  try {
    await competitor.query("BEGIN");
    await competitor.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [lockedTaskId]);

    const outcome = await executor([{ content: "ok" }]).runOnce();

    expect(outcome?.taskId).toBe(nextTaskId);
  } finally {
    await competitor.query("ROLLBACK");
    competitor.release();
  }
  expect((await executor([{ content: "ok" }]).runOnce())?.taskId).toBe(lockedTaskId);
});
