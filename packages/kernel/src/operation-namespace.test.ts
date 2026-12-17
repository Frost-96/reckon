import { afterAll, beforeAll, expect, test } from "vitest";
import { createRun, createTask, type ExecutionDb, getRun, listWriteIntents } from "./index.ts";
import { operationNamespaceOf } from "./runs.ts";
import { type ExecutionTestDatabase, startExecutionTestDatabase } from "./testing.ts";
import { prepareWriteIntent, transitionWriteIntent } from "./write-intents.ts";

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

async function seededRun(seed?: string) {
  const run = await createRun(db, {
    scenario: "s",
    config: { model: scripted, ...(seed === undefined ? {} : { seed }) },
  });
  const found = await getRun(db, run.id);
  if (found === undefined) {
    throw new Error("The run vanished");
  }
  return found;
}

test("tasks of runs seeded alike share write operation identities, one per position in the run, so a replay sees the same client refs", async () => {
  const first = await seededRun("seed-1");
  const second = await seededRun("seed-1");
  const a = await createTask(db, { customerId: "C1", runId: first.id });
  const b = await createTask(db, { customerId: "C1", runId: second.id });
  const later = await createTask(db, { customerId: "C1", runId: first.id });

  expect(await operationNamespaceOf(db, a.id, first)).toBe("seed-1#1");
  expect(await operationNamespaceOf(db, b.id, second)).toBe("seed-1#1");
  expect(await operationNamespaceOf(db, later.id, first)).toBe("seed-1#2");
});

test("a task outside a run, or in a run without a seed, keeps its own task id as the namespace", async () => {
  const unseeded = await seededRun();
  const inRun = await createTask(db, { customerId: "C1", runId: unseeded.id });
  const runless = await createTask(db, { customerId: "C1" });

  expect(await operationNamespaceOf(db, inRun.id, unseeded)).toBe(inRun.id);
  expect(await operationNamespaceOf(db, runless.id, undefined)).toBe(runless.id);
});

test("two tasks may hold a write intent under the same operation id, and moving one leaves the other as it was", async () => {
  const [first, second] = [await seededRun("seed-2"), await seededRun("seed-2")];
  const a = await createTask(db, { customerId: "C1", runId: first.id });
  const b = await createTask(db, { customerId: "C1", runId: second.id });
  const intent = { operationId: "op-1", tool: "book_room", operation: "hold_room", parameters: {} };
  await prepareWriteIntent(db, { ...intent, taskId: a.id });
  await prepareWriteIntent(db, { ...intent, taskId: b.id });

  await transitionWriteIntent(
    db,
    { taskId: a.id, operationId: "op-1" },
    {
      from: "PREPARED",
      to: "CANCELLED",
    },
  );

  expect(await listWriteIntents(db, a.id)).toMatchObject([{ state: "CANCELLED" }]);
  expect(await listWriteIntents(db, b.id)).toMatchObject([{ state: "PREPARED" }]);
});
