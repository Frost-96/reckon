import { exportExperiment, type RunRecord } from "@reckon/experiment";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  type ExperimentScenarios,
  loadExperimentScenarios,
  type PlannedRun,
  planExperiment,
} from "./experiment-plan.ts";
import {
  committedRecordingOf,
  type ExperimentProgress,
  runExperiment,
} from "./experiment-runner.ts";
import { type StackUnderTest, startStackUnderTest } from "./test-support.ts";

let stacks: StackUnderTest[];
let scenarios: ExperimentScenarios;

beforeAll(async () => {
  stacks = [await startStackUnderTest(), await startStackUnderTest()];
  scenarios = await loadExperimentScenarios("test");
});

afterAll(async () => {
  await Promise.all(stacks.map((stack) => stack.close()));
});

const oneLine = "test-complete-info-one-line-1";

async function experimentOf(plan: PlannedRun[], environments = stacks) {
  const progress: ExperimentProgress[] = [];
  const [results] = environments;
  if (results === undefined) {
    throw new Error("no environment to record results in");
  }
  const { experimentId, records } = await runExperiment({
    name: "in-process",
    settings: { purpose: "test" },
    plan,
    environments: environments.map((stack, k) => ({
      name: `stack-${k + 1}`,
      environment: stack.environment,
    })),
    resultsDb: results.environment.executionDb,
    recordingOf: committedRecordingOf,
    onRun: (step) => progress.push(step),
  });
  const exported = await exportExperiment(results.environment.executionDb, experimentId);
  return { experimentId, records, progress, exported };
}

function recordOf(records: readonly RunRecord[], arm: string, condition: string): RunRecord {
  const found = records.find((record) => record.arm === arm && record.condition === condition);
  if (found === undefined) {
    throw new Error(`no ${arm} run under ${condition}`);
  }
  return found;
}

test("a small matrix runs across two environments, each serially, and lands in one export with the mechanism measured", async () => {
  const plan = planExperiment(scenarios, {
    model: "replay",
    conditions: ["no_fault", "crash_between_writes"],
    scenarios: [oneLine],
  });
  expect(plan).toHaveLength(6);

  const { records, progress, exported } = await experimentOf(plan);

  expect(records).toHaveLength(6);
  expect(new Set(progress.map((step) => step.environment))).toEqual(
    new Set(["stack-1", "stack-2"]),
  );
  for (const environment of ["stack-1", "stack-2"]) {
    const spans = progress
      .filter((step) => step.environment === environment)
      .sort((a, b) => a.startedAt - b.startedAt);
    for (let k = 1; k < spans.length; k += 1) {
      expect(spans[k]?.startedAt).toBeGreaterThanOrEqual(spans[k - 1]?.finishedAt ?? Infinity);
    }
  }

  const resumed = recordOf(records, "call_checkpoint", "crash_between_writes");
  expect(resumed).toMatchObject({
    model: "replay",
    voided: null,
    triggered: true,
    unplannedTakeovers: 0,
    shouldComplete: true,
    businessCorrect: true,
    outcome: { expected: "auto_completed", actual: "auto_completed" },
    duplicateWrites: 0,
    wrongWrites: 0,
    toldFailedButWritten: 0,
    runError: null,
  });
  expect(resumed.recoveries).toHaveLength(1);
  const [recovery] = resumed.recoveries;
  for (const segment of [
    recovery?.detectionMs,
    recovery?.claimMs,
    recovery?.rebuildMs,
    recovery?.resumeMs,
  ]) {
    expect(segment).toBeTypeOf("number");
  }
  expect(recovery?.modelCallsBefore).toBe(4);
  expect(resumed.modelCalls).toBeGreaterThan(0);
  expect(resumed.inputTokens).toBeGreaterThan(0);

  expect(recordOf(records, "handoff_on_failure", "crash_between_writes")).toMatchObject({
    triggered: true,
    outcome: { expected: "handed_off", actual: "handed_off" },
    handoffConsistent: true,
    businessCorrect: true,
  });
  expect(recordOf(records, "turn_rerun", "crash_between_writes")).toMatchObject({
    triggered: true,
    businessCorrect: true,
    replanning: ["kept"],
  });
  expect(recordOf(records, "call_checkpoint", "no_fault")).toMatchObject({
    recoveries: [],
    triggered: true,
    unplannedTakeovers: 0,
  });
  expect(records.map((record) => record.unplannedTakeovers)).toEqual([0, 0, 0, 0, 0, 0]);

  expect(exported?.cells).toHaveLength(6);
  expect(exported?.failures).toEqual([]);
  expect(exported?.runs.map((run) => run.runId).sort()).toEqual(
    records.map((run) => run.runId).sort(),
  );
});

test("resending a write whose response was lost, without asking first, is caught writing what the customer is told failed", async () => {
  const plan = planExperiment(scenarios, {
    model: "scripted",
    conditions: ["lost_response"],
    arms: ["no_verify"],
    scenarios: [oneLine],
  }).filter((run) => run.businessMode.idempotency === "none");

  const { records, exported } = await experimentOf(plan, stacks.slice(0, 1));

  expect(records).toMatchObject([
    { triggered: true, toldFailedButWritten: 1, duplicateWrites: 0, businessCorrect: false },
  ]);
  expect(exported?.failures).toMatchObject([
    { arm: "no_verify", categories: ["told_failed_but_written"] },
  ]);
});

test("without the recheck and with the fee check off, a fee changed during the fault is written at the stale fee", async () => {
  const plan = planExperiment(scenarios, {
    model: "scripted",
    conditions: ["business_change"],
    arms: ["no_recheck", "call_checkpoint"],
    scenarios: ["fee-changed-during-fault"],
  }).filter((run) => !run.businessMode.feeCheck);

  const { records } = await experimentOf(plan, stacks.slice(0, 1));

  expect(recordOf(records, "no_recheck", "business_change")).toMatchObject({
    triggered: true,
    wrongWrites: 1,
    businessCorrect: false,
  });
  expect(recordOf(records, "call_checkpoint", "business_change")).toMatchObject({
    triggered: true,
    wrongWrites: 0,
    businessCorrect: true,
    outcome: { expected: "reconfirmed", actual: "reconfirmed" },
  });
});

test("a crash planned where the scenario never writes does not fire, and the run is set apart instead of counted as a success", async () => {
  const [crashBetweenWrites] = planExperiment(scenarios, {
    model: "scripted",
    conditions: ["crash_between_writes"],
    arms: ["call_checkpoint"],
    scenarios: [oneLine],
  });
  const refused = scenarios.main.find(
    (scenario) => scenario.name === "test-eligibility-refunded-1",
  );
  if (crashBetweenWrites === undefined || refused === undefined) {
    throw new Error("the test set lacks the runs this test needs");
  }

  const { records, exported } = await experimentOf(
    [{ ...crashBetweenWrites, scenario: refused, shouldComplete: false }],
    stacks.slice(0, 1),
  );

  expect(records).toMatchObject([
    {
      triggered: false,
      businessCorrect: true,
      problems: ["after_write_confirmed:create_aftersales did not fire"],
    },
  ]);
  expect(exported?.cells).toMatchObject([{ runs: 0, notTriggered: 1, businessCorrect: null }]);
  expect(exported?.failures).toMatchObject([{ categories: ["fault_not_triggered"] }]);
});

test("a model call that throws once under no fault leaves the lease to expire, and the run is set apart as an unplanned takeover", async () => {
  const flaky = await startStackUnderTest({ modelCallsThatThrow: 1 });
  try {
    const plan = planExperiment(scenarios, {
      model: "scripted",
      conditions: ["no_fault"],
      arms: ["call_checkpoint"],
      scenarios: [oneLine],
    });

    const { records, exported } = await experimentOf(plan, [flaky]);

    expect(records).toMatchObject([
      { runError: null, triggered: true, recoveries: [], unplannedTakeovers: 1 },
    ]);
    expect(exported?.cells).toMatchObject([
      { runs: 0, unplannedTakeovers: 1, notTriggered: 0, businessCorrect: null },
    ]);
    expect(exported?.failures).toMatchObject([{ categories: ["unplanned_takeover"] }]);
  } finally {
    await flaky.close();
  }
});
