import { expect, test } from "vitest";
import { curveBusinessModes, efficiencyCurve } from "./efficiency-curve.ts";
import type { RunRecord } from "./experiment-api.ts";

const keyMode = { idempotency: "key", feeCheck: true } as const;

let serial = 0;

function run(overrides: Partial<RunRecord> & { callsBefore?: number | null }): RunRecord {
  const { callsBefore = 2, ...fields } = overrides;
  serial += 1;
  return {
    runId: `run-${serial}`,
    scenario: "s",
    shouldComplete: true,
    arm: "turn_rerun",
    condition: "crash_between_writes",
    model: "replay",
    businessMode: { idempotency: "key", feeCheck: true },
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
    runError: null,
    recoveries: [
      {
        faultPoint: "between_writes",
        detectionMs: null,
        claimMs: null,
        rebuildMs: null,
        resumeMs: null,
        containerRestartMs: null,
        modelCallsBefore: callsBefore,
      },
    ],
    modelCalls: 0,
    inputTokens: null,
    outputTokens: null,
    repeatedModelCalls: 0,
    repeatedToolCalls: 0,
    recheckReads: 0,
    durationMs: 0,
    replanning: [],
    problems: [],
    ...fields,
  };
}

test("each main arm averages its repeated model calls over the runs with the same model calls before the fault", () => {
  const runs = [
    run({ arm: "turn_rerun", callsBefore: 2, repeatedModelCalls: 2 }),
    run({ arm: "turn_rerun", callsBefore: 2, repeatedModelCalls: 3 }),
    run({ arm: "turn_rerun", callsBefore: 4, repeatedModelCalls: 4 }),
    run({ arm: "call_checkpoint", callsBefore: 4, repeatedModelCalls: 0 }),
    run({ arm: "call_checkpoint", callsBefore: 2, repeatedModelCalls: 1 }),
  ];

  expect(
    efficiencyCurve(runs, {
      metric: "repeatedModelCalls",
      condition: null,
      model: null,
      businessMode: keyMode,
    }),
  ).toEqual([
    {
      arm: "turn_rerun",
      points: [
        { callsBefore: 2, mean: 2.5, runs: 2 },
        { callsBefore: 4, mean: 4, runs: 1 },
      ],
    },
    {
      arm: "call_checkpoint",
      points: [
        { callsBefore: 2, mean: 1, runs: 1 },
        { callsBefore: 4, mean: 0, runs: 1 },
      ],
    },
  ]);
});

test("runs left out of every rate are left out of the curve too: run errors, unplanned takeovers, faults that did not fire", () => {
  const runs = [
    run({ repeatedModelCalls: 2 }),
    run({ runError: "stack died", repeatedModelCalls: 9 }),
    run({ unplannedTakeovers: 1, repeatedModelCalls: 9 }),
    run({ triggered: false, repeatedModelCalls: 9 }),
  ];

  expect(
    efficiencyCurve(runs, {
      metric: "repeatedModelCalls",
      condition: null,
      model: null,
      businessMode: keyMode,
    }),
  ).toEqual([{ arm: "turn_rerun", points: [{ callsBefore: 2, mean: 2, runs: 1 }] }]);
});

test("lease sweep runs, ablation arms and runs with no recorded fault are not on the curve", () => {
  const runs = [
    run({ repeatedModelCalls: 2 }),
    run({ arm: "call_checkpoint", lease: { seconds: 3, heartbeatIntervalMs: 900 } }),
    run({ arm: "no_verify" }),
    run({ arm: "no_recheck" }),
    run({ condition: "no_fault", recoveries: [] }),
    run({ callsBefore: null }),
  ];

  expect(
    efficiencyCurve(runs, {
      metric: "repeatedModelCalls",
      condition: null,
      model: null,
      businessMode: keyMode,
    }),
  ).toEqual([{ arm: "turn_rerun", points: [{ callsBefore: 2, mean: 2, runs: 1 }] }]);
});

test("the curve can be narrowed to one fault condition and one model, and can plot repeated tool calls", () => {
  const runs = [
    run({ condition: "crash_after_reads", model: "replay", repeatedToolCalls: 1 }),
    run({ condition: "crash_after_reads", model: "real", repeatedToolCalls: 7 }),
    run({ condition: "crash_between_writes", model: "replay", repeatedToolCalls: 5 }),
  ];

  expect(
    efficiencyCurve(runs, {
      metric: "repeatedToolCalls",
      condition: "crash_after_reads",
      model: "replay",
      businessMode: keyMode,
    }),
  ).toEqual([{ arm: "turn_rerun", points: [{ callsBefore: 2, mean: 1, runs: 1 }] }]);
});

test("the arms come in a fixed order whatever order the runs arrive in", () => {
  const runs = [
    run({ arm: "handoff_on_failure" }),
    run({ arm: "call_checkpoint" }),
    run({ arm: "turn_rerun" }),
  ];

  expect(
    efficiencyCurve(runs, {
      metric: "repeatedModelCalls",
      condition: null,
      model: null,
      businessMode: keyMode,
    }).map((series) => series.arm),
  ).toEqual(["turn_rerun", "call_checkpoint", "handoff_on_failure"]);
});

test("each business mode is a curve of its own: runs under another idempotency mode or fee check never join its points", () => {
  const runs = [
    run({ repeatedModelCalls: 1 }),
    run({ businessMode: { idempotency: "none", feeCheck: true }, repeatedModelCalls: 5 }),
    run({ businessMode: { idempotency: "key", feeCheck: false }, repeatedModelCalls: 7 }),
  ];

  expect(
    efficiencyCurve(runs, {
      metric: "repeatedModelCalls",
      condition: null,
      model: null,
      businessMode: keyMode,
    }),
  ).toEqual([{ arm: "turn_rerun", points: [{ callsBefore: 2, mean: 1, runs: 1 }] }]);
  expect(
    efficiencyCurve(runs, {
      metric: "repeatedModelCalls",
      condition: null,
      model: null,
      businessMode: { idempotency: "none", feeCheck: true },
    }),
  ).toEqual([{ arm: "turn_rerun", points: [{ callsBefore: 2, mean: 5, runs: 1 }] }]);
});

test("the business modes to choose from are those of the curve's runs, the default mode first", () => {
  const runs = [
    run({ businessMode: { idempotency: "none", feeCheck: true } }),
    run({}),
    run({ businessMode: { idempotency: "none", feeCheck: true } }),
    run({
      businessMode: { idempotency: "key", feeCheck: false },
      condition: "no_fault",
      recoveries: [],
    }),
  ];

  expect(curveBusinessModes(runs)).toEqual([keyMode, { idempotency: "none", feeCheck: true }]);
});
