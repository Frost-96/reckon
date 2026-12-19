import { expect, test } from "vitest";
import type { CellSummary, Spread } from "./experiment-api.ts";
import { leaseSweepBars } from "./lease-sweep-bars.ts";

function median(value: number): Spread {
  return { count: 3, median: value, p90: value * 2 };
}

function sweptCell(
  seconds: number,
  condition: CellSummary["condition"],
  recovery: Partial<CellSummary["recovery"]>,
): CellSummary {
  return {
    arm: "call_checkpoint",
    condition,
    businessMode: { idempotency: "key", feeCheck: true },
    model: "replay",
    lease: { seconds, heartbeatIntervalMs: seconds * 300 },
    runs: 4,
    voided: 0,
    notTriggered: 0,
    unplannedTakeovers: 0,
    unplannedExpiries: 0,
    writesInUnplannedTakeovers: { duplicate: 0, wrong: 0, toldFailedButWritten: 0 },
    runErrors: 0,
    businessCorrect: null,
    autoCompleted: { shouldComplete: null, shouldNotComplete: null },
    handedOff: null,
    duplicateWrites: { total: 0, runs: null },
    wrongWrites: { total: 0, runs: null },
    toldFailedButWritten: { total: 0, runs: null },
    recovery: {
      detection: null,
      claim: null,
      rebuild: null,
      resume: null,
      containerRestart: null,
      ...recovery,
    },
    modelCalls: null,
    inputTokens: null,
    outputTokens: null,
    repeatedModelCalls: null,
    repeatedToolCalls: null,
    recheckReads: null,
    duration: null,
    replanningDeviation: null,
  };
}

test("each swept lease of a condition with recoveries is one bar of the four sequential segment medians, shortest lease first", () => {
  const cells = [
    sweptCell(30, "crash_between_writes", {
      detection: median(28000),
      claim: median(400),
      rebuild: median(30),
      resume: median(20),
      containerRestart: median(900),
    }),
    sweptCell(3, "crash_between_writes", {
      detection: median(2500),
      claim: median(300),
      rebuild: median(25),
      resume: median(15),
    }),
    sweptCell(3, "no_fault", {}),
    { ...sweptCell(10, "crash_between_writes", { detection: median(1) }), lease: null },
  ];

  expect(leaseSweepBars(cells)).toEqual([
    {
      condition: "crash_between_writes",
      bars: [
        {
          seconds: 3,
          samples: 3,
          segments: [
            { segment: "detection", median: 2500 },
            { segment: "claim", median: 300 },
            { segment: "rebuild", median: 25 },
            { segment: "resume", median: 15 },
          ],
        },
        {
          seconds: 30,
          samples: 3,
          segments: [
            { segment: "detection", median: 28000 },
            { segment: "claim", median: 400 },
            { segment: "rebuild", median: 30 },
            { segment: "resume", median: 20 },
          ],
        },
      ],
    },
  ]);
});

test("a segment with no samples is drawn as zero so the other segments still stack", () => {
  const cells = [sweptCell(10, "crash_between_writes", { detection: median(9000) })];

  expect(leaseSweepBars(cells)[0]?.bars[0]?.segments).toEqual([
    { segment: "detection", median: 9000 },
    { segment: "claim", median: 0 },
    { segment: "rebuild", median: 0 },
    { segment: "resume", median: 0 },
  ]);
});
