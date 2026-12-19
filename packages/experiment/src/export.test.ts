import { randomUUID } from "node:crypto";
import { createRun, markDemoRun } from "@reckon/kernel";
import { type ExecutionTestDatabase, startExecutionTestDatabase } from "@reckon/kernel/testing";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  createExperiment,
  exportExperiment,
  listExperiments,
  type RunRecord,
  recordExperimentRun,
} from "./index.ts";

let database: ExecutionTestDatabase;

beforeAll(async () => {
  database = await startExecutionTestDatabase();
});

afterAll(async () => {
  await database.close();
});

function record(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    runId: randomUUID(),
    scenario: "test-complete-info-one-line-1",
    shouldComplete: true,
    arm: "call_checkpoint",
    condition: "crash_between_writes",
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
    recoveries: [
      {
        faultPoint: "after_write_confirmed:create_aftersales",
        detectionMs: 10_000,
        claimMs: 50,
        rebuildMs: 20,
        resumeMs: 5,
        containerRestartMs: 900,
        modelCallsBefore: 4,
      },
    ],
    modelCalls: 5,
    inputTokens: 1000,
    outputTokens: 100,
    repeatedModelCalls: 0,
    repeatedToolCalls: 0,
    recheckReads: 2,
    durationMs: 12_000,
    replanning: [],
    problems: [],
    runError: null,
    ...overrides,
  };
}

async function experimentWith(records: readonly RunRecord[]): Promise<string> {
  const { id } = await createExperiment(database.db, { name: "export test", settings: {} });
  for (const run of records) {
    await recordExperimentRun(database.db, id, run);
  }
  return id;
}

async function exported(records: readonly RunRecord[]) {
  const result = await exportExperiment(database.db, await experimentWith(records));
  if (result === undefined) {
    throw new Error("the experiment just recorded was not found");
  }
  return result;
}

function withoutIdentity<T extends { experiment: unknown }>(result: T) {
  const { experiment: _, ...rest } = result;
  return rest;
}

const checkpointRuns = [
  record({ recoveries: [] }),
  record({
    recoveries: [
      {
        faultPoint: "after_write_confirmed:create_aftersales",
        detectionMs: 11_000,
        claimMs: 70,
        rebuildMs: 40,
        resumeMs: 15,
        containerRestartMs: null,
        modelCallsBefore: 3,
      },
    ],
  }),
  record({
    shouldComplete: false,
    businessCorrect: false,
    duplicateWrites: 1,
    outcome: { expected: "auto_completed", actual: "handed_off" },
    handoffConsistent: false,
    durationMs: 20_000,
    problems: ["expected 1 aftersales orders, found 2"],
  }),
];

describe("one cell of the result table", () => {
  test("rates carry their Wilson interval, the auto-completion rate splits by whether the scenario should complete, timings give median and P90", async () => {
    const { cells } = await exported(checkpointRuns);

    expect(cells).toHaveLength(1);
    const [cell] = cells;
    expect(cell).toMatchObject({
      arm: "call_checkpoint",
      condition: "crash_between_writes",
      businessMode: { idempotency: "key", feeCheck: true },
      model: "replay",
      runs: 3,
      voided: 0,
      notTriggered: 0,
      businessCorrect: { successes: 2, trials: 3 },
      autoCompleted: {
        shouldComplete: { successes: 2, trials: 2, upper: 1 },
        shouldNotComplete: { successes: 0, trials: 1, lower: 0 },
      },
      handedOff: { successes: 1, trials: 3 },
      duplicateWrites: { total: 1, runs: { successes: 1, trials: 3 } },
      wrongWrites: { total: 0, runs: { successes: 0, trials: 3 } },
      toldFailedButWritten: { total: 0 },
      recovery: {
        detection: { count: 2, median: 10_500, p90: 10_900 },
        claim: { count: 2, median: 60 },
        containerRestart: { count: 1, median: 900 },
      },
      modelCalls: { total: 15, mean: 5 },
      inputTokens: { total: 3000, mean: 1000 },
      recheckReads: { total: 6, mean: 2 },
      duration: { count: 3, median: 12_000, p90: 18_400 },
      replanningDeviation: null,
    });
    expect(cell?.businessCorrect?.lower).toBeCloseTo(0.2076596008020477, 12);
  });

  test("the turn-rerun arm reports how often its replanning deviated from the confirmed parameters", async () => {
    const { cells } = await exported([
      record({ arm: "turn_rerun", replanning: ["kept"] }),
      record({ arm: "turn_rerun", replanning: ["deviated", "kept"] }),
      record({ arm: "turn_rerun", replanning: ["no_confirmation"] }),
    ]);

    expect(cells[0]?.replanningDeviation).toMatchObject({ successes: 1, trials: 3 });
  });
});

test("cells split by arm, fault condition, business mode and model, in the order the experiment ran them", async () => {
  const { cells } = await exported([
    record({ arm: "turn_rerun" }),
    record(),
    record({ businessMode: { idempotency: "none", feeCheck: true } }),
    record({ model: "scripted" }),
    record({ condition: "no_fault", recoveries: [] }),
    record({ arm: "turn_rerun" }),
  ]);

  expect(
    cells.map(({ arm, condition, businessMode, model, runs }) => [
      arm,
      condition,
      businessMode.idempotency,
      model,
      runs,
    ]),
  ).toEqual([
    ["turn_rerun", "crash_between_writes", "key", "replay", 2],
    ["call_checkpoint", "crash_between_writes", "key", "replay", 1],
    ["call_checkpoint", "crash_between_writes", "none", "replay", 1],
    ["call_checkpoint", "crash_between_writes", "key", "scripted", 1],
    ["call_checkpoint", "no_fault", "key", "replay", 1],
  ]);
});

test("a demo run mixed in leaves the export unchanged, whether its result or the run table marks it", async () => {
  const baseline = await exported(checkpointRuns);
  const markedLater = await createRun(database.db, {
    scenario: "test-complete-info-one-line-1",
    config: { model: { kind: "scripted", turns: [] } },
  });
  await markDemoRun(database.db, markedLater.id);

  const withDemo = await exported([
    ...checkpointRuns,
    record({ demo: true, businessCorrect: false, duplicateWrites: 3 }),
    record({ runId: markedLater.id, businessCorrect: false, problems: ["demo"] }),
  ]);

  expect(withoutIdentity(withDemo)).toEqual(withoutIdentity(baseline));
});

test("a voided run mixed in leaves the export unchanged but adds one to its cell's voided count", async () => {
  const baseline = await exported(checkpointRuns);

  const withVoided = await exported([
    ...checkpointRuns,
    record({
      voided: { turn: 2, modelCall: 1 },
      businessCorrect: false,
      outcome: { expected: "auto_completed", actual: null },
    }),
  ]);

  const [cell] = withVoided.cells;
  const [before] = baseline.cells;
  expect(cell?.voided).toBe(1);
  expect({ ...cell, voided: 0 }).toEqual(before);
  expect(withVoided.failures).toEqual(baseline.failures);
  expect(withVoided.runs).toEqual(baseline.runs);
  expect(withVoided.comparisons).toEqual(baseline.comparisons);
});

test("a cell whose every run was voided still shows, with its voided count and no rates", async () => {
  const { cells } = await exported([record({ voided: { turn: 1, modelCall: 2 } })]);

  expect(cells).toMatchObject([{ runs: 0, voided: 1, businessCorrect: null, duration: null }]);
});

test("runs whose planned fault never fired are counted apart and left out of the rates, so a condition that did not happen cannot pass", async () => {
  const { cells, failures } = await exported([
    record(),
    record({ triggered: false, recoveries: [], problems: ["after_write_confirmed did not fire"] }),
  ]);

  expect(cells[0]).toMatchObject({
    runs: 1,
    notTriggered: 1,
    businessCorrect: { successes: 1, trials: 1 },
  });
  expect(failures).toMatchObject([{ categories: ["fault_not_triggered"] }]);
});

test("every failing run is listed with its categories, most serious first", async () => {
  const lostWrite = record({
    arm: "no_verify",
    condition: "lost_response",
    businessMode: { idempotency: "none", feeCheck: true },
    businessCorrect: false,
    duplicateWrites: 1,
    toldFailedButWritten: 1,
    problems: ["expected 1 aftersales orders, found 2"],
  });
  const wrongEnding = record({
    condition: "business_change",
    scenario: "fee-changed-during-fault",
    outcome: { expected: "reconfirmed", actual: "auto_completed" },
    businessCorrect: false,
    wrongWrites: 1,
  });
  const unfinished = record({ outcome: { expected: "auto_completed", actual: null } });
  const handoffAtOdds = record({
    arm: "handoff_on_failure",
    outcome: { expected: "handed_off", actual: "handed_off" },
    handoffConsistent: false,
    businessCorrect: false,
  });
  const missing = record({ businessCorrect: false, problems: ["expected 1 aftersales, found 0"] });

  const { failures } = await exported([
    record(),
    lostWrite,
    wrongEnding,
    unfinished,
    handoffAtOdds,
    missing,
  ]);

  expect(failures).toEqual([
    {
      runId: lostWrite.runId,
      scenario: lostWrite.scenario,
      arm: "no_verify",
      condition: "lost_response",
      businessMode: { idempotency: "none", feeCheck: true },
      model: "replay",
      repetition: 1,
      outcome: { expected: "auto_completed", actual: "auto_completed" },
      categories: ["duplicate_write", "told_failed_but_written"],
      problems: ["expected 1 aftersales orders, found 2"],
    },
    expect.objectContaining({
      runId: wrongEnding.runId,
      categories: ["wrong_write", "outcome_mismatch"],
    }),
    expect.objectContaining({ runId: unfinished.runId, categories: ["outcome_mismatch"] }),
    expect.objectContaining({
      runId: handoffAtOdds.runId,
      categories: ["handoff_inconsistent"],
    }),
    expect.objectContaining({ runId: missing.runId, categories: ["business_mismatch"] }),
  ]);
});

describe("hypothesis tests", () => {
  const real = (arm: RunRecord["arm"], scenario: string, repetition: number, correct: boolean) =>
    record({
      arm,
      scenario,
      repetition,
      model: "real",
      businessCorrect: correct,
      ...(correct
        ? {}
        : { outcome: { expected: "auto_completed", actual: "handed_off" } as const }),
    });

  test("real-model runs pair call checkpoint with each baseline by scenario and repetition, and McNemar's exact test reads the discordant pairs", async () => {
    const { comparisons } = await exported([
      real("call_checkpoint", "s1", 1, true),
      real("call_checkpoint", "s1", 2, true),
      real("call_checkpoint", "s2", 1, true),
      real("call_checkpoint", "s3", 1, false),
      real("turn_rerun", "s1", 1, false),
      real("turn_rerun", "s1", 2, false),
      real("turn_rerun", "s2", 1, true),
      real("turn_rerun", "s3", 1, false),
      real("turn_rerun", "s4", 1, false),
      real("handoff_on_failure", "s1", 1, true),
    ]);

    expect(comparisons).toContainEqual({
      condition: "crash_between_writes",
      businessMode: { idempotency: "key", feeCheck: true },
      metric: "businessCorrect",
      first: "call_checkpoint",
      second: "turn_rerun",
      pairs: 4,
      both: 1,
      onlyFirst: 2,
      onlySecond: 0,
      neither: 1,
      pValue: 0.5,
    });
    expect(comparisons).toContainEqual(
      expect.objectContaining({
        metric: "autoCompleted",
        first: "call_checkpoint",
        second: "handoff_on_failure",
        pairs: 1,
        pValue: 1,
      }),
    );
  });

  test("a run with an unplanned takeover leaves the test, and its pair goes with it", async () => {
    const { comparisons } = await exported([
      real("call_checkpoint", "s1", 1, true),
      real("turn_rerun", "s1", 1, false),
      { ...real("call_checkpoint", "s2", 1, true), unplannedTakeovers: 1 },
      real("turn_rerun", "s2", 1, false),
    ]);

    expect(comparisons).toContainEqual(
      expect.objectContaining({ metric: "businessCorrect", pairs: 1, onlyFirst: 1 }),
    );
  });

  test("replayed runs are never tested", async () => {
    const { comparisons } = await exported([
      record({ scenario: "s1" }),
      record({ scenario: "s1", arm: "turn_rerun", businessCorrect: false }),
    ]);

    expect(comparisons).toEqual([]);
  });
});

test("experiments are listed newest first with how many runs each recorded, and an unknown one exports nothing", async () => {
  const id = await experimentWith([record(), record()]);

  const listed = await listExperiments(database.db);

  expect(listed[0]).toMatchObject({ id, name: "export test", runs: 2 });
  expect(await exportExperiment(database.db, randomUUID())).toBeUndefined();
});

test("a run the evaluator could not finish is listed as a run error and left out of the rates", async () => {
  const broken = record({
    runError: "Turn 2 of task 1 ended without a message to the customer",
    triggered: false,
    businessCorrect: false,
    outcome: { expected: "auto_completed", actual: null },
  });

  const { cells, failures } = await exported([record(), broken]);

  expect(cells[0]).toMatchObject({ runs: 1, notTriggered: 0, runErrors: 1 });
  expect(failures).toMatchObject([{ runId: broken.runId, categories: ["run_error"] }]);
});

describe("unplanned takeovers", () => {
  test("a run with a lease expiry no planned fault accounts for is counted apart and left out of every rate and timing", async () => {
    const taken = record({
      condition: "no_fault",
      recoveries: [],
      unplannedTakeovers: 1,
      businessCorrect: false,
      durationMs: 60_000,
    });

    const { cells, failures } = await exported([
      record({ condition: "no_fault", recoveries: [] }),
      taken,
    ]);

    expect(cells[0]).toMatchObject({
      runs: 1,
      unplannedTakeovers: 1,
      notTriggered: 0,
      runErrors: 0,
      businessCorrect: { successes: 1, trials: 1 },
      duration: { count: 1, median: 12_000 },
    });
    expect(failures).toEqual([
      expect.objectContaining({ runId: taken.runId, categories: ["unplanned_takeover"] }),
    ]);
  });

  test("a run both taken over unplanned and whose fault never fired falls under the unplanned takeover only, and a run error outranks both", async () => {
    const both = record({ triggered: false, recoveries: [], unplannedTakeovers: 2 });
    const broken = record({
      runError: "the conversation timed out",
      triggered: false,
      unplannedTakeovers: 1,
    });

    const { cells, failures } = await exported([both, broken]);

    expect(cells[0]).toMatchObject({
      runs: 0,
      unplannedTakeovers: 1,
      notTriggered: 0,
      runErrors: 1,
    });
    expect(failures).toEqual([
      expect.objectContaining({ runId: both.runId, categories: ["unplanned_takeover"] }),
      expect.objectContaining({ runId: broken.runId, categories: ["run_error"] }),
    ]);
  });

  test("a recorded run must say how many unplanned takeovers it had", async () => {
    const { unplannedTakeovers: _, ...legacy } = record();
    const { id } = await createExperiment(database.db, { name: "legacy", settings: {} });

    await expect(recordExperimentRun(database.db, id, legacy as RunRecord)).rejects.toThrow(
      /unplannedTakeovers/,
    );
  });
});

describe("the lease sweep", () => {
  const short = { seconds: 3, heartbeatIntervalMs: 900 };
  const long = { seconds: 30, heartbeatIntervalMs: 9000 };

  test("cells split by the lease the runs were configured with; a run left to the executors' lease is a cell of its own", async () => {
    const { cells } = await exported([
      record({ lease: short }),
      record({ lease: long }),
      record(),
      record({ lease: short }),
    ]);

    expect(cells.map(({ lease, runs }) => [lease?.seconds ?? null, runs])).toEqual([
      [3, 2],
      [30, 1],
      [null, 1],
    ]);
  });

  test("a run recorded before leases could be configured reads as left to the executors' lease", async () => {
    const { lease: _, ...earlier } = record();
    const { id } = await createExperiment(database.db, { name: "earlier", settings: {} });
    await recordExperimentRun(database.db, id, earlier as RunRecord);

    expect((await exportExperiment(database.db, id))?.cells).toMatchObject([{ lease: null }]);
  });

  test("each cell counts every lease expiry no planned fault accounts for, zero included, and the writes in the runs they happened in", async () => {
    const noFault = { condition: "no_fault" as const, recoveries: [] };
    const { cells } = await exported([
      record({ ...noFault, lease: short, unplannedTakeovers: 2 }),
      record({ ...noFault, lease: short, unplannedTakeovers: 1, duplicateWrites: 1 }),
      record({ ...noFault, lease: short, duplicateWrites: 1 }),
      record({
        ...noFault,
        lease: short,
        unplannedTakeovers: 1,
        voided: { turn: 1, modelCall: 2 },
      }),
      record({ ...noFault, lease: short, unplannedTakeovers: 1, runError: "timed out" }),
      record({ ...noFault, lease: long }),
    ]);

    expect(
      cells.map(({ lease, unplannedTakeovers, unplannedExpiries, writesInUnplannedTakeovers }) => ({
        seconds: lease?.seconds,
        unplannedTakeovers,
        unplannedExpiries,
        writesInUnplannedTakeovers,
      })),
    ).toEqual([
      {
        seconds: 3,
        unplannedTakeovers: 2,
        unplannedExpiries: 4,
        writesInUnplannedTakeovers: { duplicate: 1, wrong: 0, toldFailedButWritten: 0 },
      },
      {
        seconds: 30,
        unplannedTakeovers: 0,
        unplannedExpiries: 0,
        writesInUnplannedTakeovers: { duplicate: 0, wrong: 0, toldFailedButWritten: 0 },
      },
    ]);
  });
});
