import { setTimeout as sleep } from "node:timers/promises";
import { startLogicalClock } from "@reckon/shared";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  closeIdleTasks,
  createRun,
  createTask,
  type ExecutionDb,
  getTask,
  postCustomerMessage,
} from "./index.ts";
import { type ExecutionTestDatabase, startExecutionTestDatabase } from "./testing.ts";

// The idle timeout of normal use (闲置超时): a task its customer leaves waiting for 24 hours of
// business time is closed.

let database: ExecutionTestDatabase;
let db: ExecutionDb;

beforeAll(async () => {
  database = await startExecutionTestDatabase();
  db = database.db;
});

afterAll(async () => {
  await database.close();
});

const model = { kind: "scripted" as const, turns: [] };

test("a task its customer leaves idle for 24 hours of its run's logical clock is closed; one still in use, or busy, is not", async () => {
  // 24 logical hours in one real second.
  const run = await createRun(db, {
    scenario: "idle",
    config: { model, clock: startLogicalClock(24 * 60 * 60) },
  });
  const idle = await createTask(db, { customerId: "C1", runId: run.id });
  const busy = await createTask(db, { customerId: "C1", runId: run.id });
  // Outside any run, business time is the wall clock.
  const wallClock = await createTask(db, { customerId: "C1" });

  const early = await closeIdleTasks(db);
  await sleep(500);
  await postCustomerMessage(db, busy.id, "hello?");
  await sleep(600);
  const late = await closeIdleTasks(db);

  expect(early).toEqual([]);
  expect(late).toEqual([idle.id]);
  expect(await getTask(db, idle.id)).toMatchObject({ state: "CLOSED" });
  expect(await getTask(db, busy.id)).toMatchObject({ state: "READY" });
  expect(await getTask(db, wallClock.id)).toMatchObject({ state: "WAITING_USER" });
});

test("a run may set its own idle timeout", async () => {
  const run = await createRun(db, { scenario: "idle", config: { model, idleTimeoutMs: 200 } });
  const task = await createTask(db, { customerId: "C1", runId: run.id });

  await sleep(250);

  expect(await closeIdleTasks(db)).toContain(task.id);
});
