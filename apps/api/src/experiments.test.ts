import { randomUUID } from "node:crypto";
import {
  createExperiment,
  exportExperiment,
  type RunRecord,
  recordExperimentRun,
} from "@reckon/experiment";
import { type ExecutionTestDatabase, startExecutionTestDatabase } from "@reckon/kernel/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, test } from "vitest";
import { buildApp } from "./app.ts";

let database: ExecutionTestDatabase;
let app: FastifyInstance;

beforeAll(async () => {
  database = await startExecutionTestDatabase();
  app = buildApp(database.pool);
});

afterAll(async () => {
  await app.close();
  await database.close();
});

function run(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    runId: randomUUID(),
    scenario: "test-complete-info-one-line-1",
    shouldComplete: true,
    arm: "call_checkpoint",
    condition: "no_fault",
    businessMode: { idempotency: "key", feeCheck: true },
    model: "replay",
    lease: null,
    repetition: 1,
    demo: false,
    voided: null,
    triggered: true,
    unplannedTakeovers: 0,
    outcome: { expected: "auto_completed", actual: "auto_completed" },
    businessCorrect: true,
    duplicateWrites: 0,
    wrongWrites: 0,
    toldFailedButWritten: 0,
    handoffConsistent: null,
    recoveries: [],
    modelCalls: 4,
    inputTokens: 900,
    outputTokens: 90,
    repeatedModelCalls: 0,
    repeatedToolCalls: 0,
    recheckReads: 0,
    durationMs: 6000,
    replanning: [],
    problems: [],
    runError: null,
    ...overrides,
  };
}

async function recorded(name: string, runs: readonly RunRecord[]): Promise<string> {
  const { id } = await createExperiment(database.db, { name, settings: { stacks: 1 } });
  for (const record of runs) {
    await recordExperimentRun(database.db, id, record);
  }
  return id;
}

test("the experiment results endpoint returns the exported table and statistics, without demo or voided runs but with the voided count", async () => {
  const id = await recorded("replay of the test set", [
    run(),
    run({ arm: "turn_rerun", businessCorrect: false, problems: ["expected 1, found 2"] }),
    run({ demo: true, businessCorrect: false }),
    run({ voided: { turn: 2, modelCall: 3 } }),
  ]);

  const response = await app.inject({ method: "GET", url: `/experiments/${id}` });

  expect(response.statusCode).toBe(200);
  const body = response.json();
  expect(body).toEqual(JSON.parse(JSON.stringify(await exportExperiment(database.db, id))));
  expect(body.experiment).toMatchObject({ id, name: "replay of the test set" });
  expect(body.cells).toMatchObject([
    { arm: "call_checkpoint", runs: 1, voided: 1, businessCorrect: { successes: 1, trials: 1 } },
    { arm: "turn_rerun", runs: 1, voided: 0, businessCorrect: { successes: 0, trials: 1 } },
  ]);
  expect(body.failures).toMatchObject([{ arm: "turn_rerun", categories: ["business_mismatch"] }]);
  expect(body.runs).toHaveLength(2);
});

test("experiments are listed newest first with their run counts", async () => {
  const older = await recorded("older", [run()]);
  const newer = await recorded("newer", [run(), run()]);

  const response = await app.inject({ method: "GET", url: "/experiments" });

  expect(response.statusCode).toBe(200);
  const listed: { id: string; name: string; runs: number; createdAt: string }[] = response.json();
  expect(listed.map((experiment) => experiment.id).slice(0, 2)).toEqual([newer, older]);
  expect(listed[0]).toMatchObject({ name: "newer", runs: 2 });
});

test("an unknown or malformed experiment id is not found", async () => {
  for (const id of [randomUUID(), "not-an-id"]) {
    const response = await app.inject({ method: "GET", url: `/experiments/${id}` });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: "EXPERIMENT_NOT_FOUND" } });
  }
});

test("the results are read-only: nothing can be written through the API", async () => {
  const id = await recorded("read only", [run()]);

  for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
    const response = await app.inject({ method, url: `/experiments/${id}`, payload: {} });

    expect(response.statusCode).toBe(404);
  }
});
