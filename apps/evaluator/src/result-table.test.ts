import { randomUUID } from "node:crypto";
import { type RunRecord, summarizeExperiment } from "@reckon/experiment";
import { expect, test } from "vitest";
import { resultTable } from "./result-table.ts";

function run(overrides: Partial<RunRecord> = {}): RunRecord {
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
        detectionMs: 10_400,
        claimMs: 60,
        rebuildMs: 25,
        resumeMs: 8,
        containerRestartMs: null,
        modelCallsBefore: 4,
      },
    ],
    modelCalls: 5,
    inputTokens: 1200,
    outputTokens: 80,
    repeatedModelCalls: 0,
    repeatedToolCalls: 0,
    recheckReads: 2,
    durationMs: 14_000,
    replanning: [],
    problems: [],
    runError: null,
    ...overrides,
  };
}

const experiment = {
  id: "e1",
  name: "replay of the test set",
  settings: {},
  createdAt: new Date(0),
};

test("the result table gives each cell a row with its rates as share, count and 95% interval, and its voided count", () => {
  const failing = run({
    businessCorrect: false,
    duplicateWrites: 1,
    problems: ["O1/L1: 2 aftersales orders written, 1 too many"],
  });
  const table = resultTable({
    experiment,
    ...summarizeExperiment([run(), run(), failing, run({ voided: { turn: 2, modelCall: 1 } })]),
  });

  expect(table).toContain("# replay of the test set");
  expect(table).toContain(
    "| call_checkpoint | crash_between_writes | key, fee check on | replay | executor default | 3 | 1 | 0 | 0 | 0 | 67% (2/3, 21–94%) |",
  );
  expect(table).toContain("10400 / 10400");
  expect(table).toContain(
    `| ${failing.runId} | test-complete-info-one-line-1 | call_checkpoint | crash_between_writes | key, fee check on | 1 | duplicate_write | O1/L1: 2 aftersales orders written, 1 too many |`,
  );
});

test("each cell lists its unplanned takeovers beside its voided, not-triggered and errored runs", () => {
  const table = resultTable({
    experiment,
    ...summarizeExperiment([
      run(),
      run({ unplannedTakeovers: 1 }),
      run({ unplannedTakeovers: 1, triggered: false }),
      run({ triggered: false }),
      run({ runError: "timed out", unplannedTakeovers: 1 }),
    ]),
  });

  expect(table).toContain("| runs | voided | not triggered | unplanned takeovers | run errors |");
  expect(table).toContain(
    "| call_checkpoint | crash_between_writes | key, fee check on | replay | executor default | 1 | 0 | 1 | 2 | 1 | 100% (1/1,",
  );
});

test("an experiment with no real-model runs says it ran no hypothesis test", () => {
  const table = resultTable({ experiment, ...summarizeExperiment([run()]) });

  expect(table).toContain("No real-model runs, so no hypothesis test.");
});

test("the no-fault cells are set side by side as the normal-run overhead", () => {
  const table = resultTable({
    experiment,
    ...summarizeExperiment([
      run({ condition: "no_fault", recoveries: [], durationMs: 9000 }),
      run({ condition: "no_fault", recoveries: [], arm: "turn_rerun", durationMs: 8000 }),
      run(),
    ]),
  });
  const overhead = table.slice(
    table.indexOf("## Normal-run overhead"),
    table.indexOf("## McNemar"),
  );

  expect(overhead).toContain(
    "| call_checkpoint | key, fee check on | replay | executor default | 1 | 9000 / 9000 | 5.0 (5) |",
  );
  expect(overhead).toContain(
    "| turn_rerun | key, fee check on | replay | executor default | 1 | 8000 / 8000 | 5.0 (5) |",
  );
  expect(overhead).not.toContain("crash_between_writes");
});

test("the lease sweep sets its cells side by side by lease, with the recovery segments and every unplanned lease expiry, zero included", () => {
  const short = { seconds: 3, heartbeatIntervalMs: 900 };
  const long = { seconds: 30, heartbeatIntervalMs: 9000 };
  const noFault = { condition: "no_fault" as const, recoveries: [] };
  const table = resultTable({
    experiment,
    ...summarizeExperiment([
      run({ lease: long }),
      run({ ...noFault, lease: long }),
      run({ ...noFault, lease: short, unplannedTakeovers: 2, duplicateWrites: 1 }),
      run({ ...noFault, lease: short }),
      run(),
    ]),
  });
  const sweep = table.slice(table.indexOf("## Lease sweep"), table.indexOf("## McNemar"));

  expect(table).toContain("| replay | 3 s, heartbeat 900 ms | 1 | 0 | 0 | 1 | 0 |");
  expect(
    sweep.split("\n").filter((line) => line.startsWith("| 3") || line.startsWith("| 30")),
  ).toEqual([
    "| 3 s | 900 ms | no_fault | 1 | 0 | 0 | 0 | 1 | 2 | 1 / 0 / 0 | – | – | – | – | 14000 / 14000 |",
    "| 30 s | 9000 ms | no_fault | 1 | 0 | 0 | 0 | 0 | 0 | 0 / 0 / 0 | – | – | – | – | 14000 / 14000 |",
    "| 30 s | 9000 ms | crash_between_writes | 1 | 0 | 0 | 0 | 0 | 0 | 0 / 0 / 0 | 10400 / 10400 | 60 / 60 | 25 / 25 | 8 / 8 | 14000 / 14000 |",
  ]);
});

test("an experiment without a lease sweep says so", () => {
  const table = resultTable({ experiment, ...summarizeExperiment([run()]) });

  expect(table).toContain("No lease sweep in this experiment.");
});
