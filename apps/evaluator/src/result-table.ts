import type {
  BusinessMode,
  CellSummary,
  ExperimentExport,
  RateInterval,
  Spread,
  Tally,
} from "@reckon/experiment";

function hundredths(value: number): number {
  return Math.round(value * 100);
}

function percent(value: number): string {
  return `${hundredths(value)}%`;
}

function rate(interval: RateInterval | null): string {
  if (interval === null) {
    return "–";
  }
  const { rate: share, successes, trials, lower, upper } = interval;
  return `${percent(share)} (${successes}/${trials}, ${hundredths(lower)}–${percent(upper)})`;
}

function ms(value: Spread | null): string {
  return value === null ? "–" : `${Math.round(value.median)} / ${Math.round(value.p90)}`;
}

function tally(value: Tally | null): string {
  return value === null ? "–" : `${value.mean.toFixed(1)} (${value.total})`;
}

function mode({ idempotency, feeCheck }: BusinessMode): string {
  return `${idempotency}, fee check ${feeCheck ? "on" : "off"}`;
}

function row(cells: readonly (string | number)[]): string {
  return `| ${cells.join(" | ")} |`;
}

function table(headings: readonly string[], rows: readonly (readonly (string | number)[])[]) {
  return [row(headings), row(headings.map(() => "---")), ...rows.map(row)].join("\n");
}

function cellRow(cell: CellSummary): (string | number)[] {
  return [
    cell.arm,
    cell.condition,
    mode(cell.businessMode),
    cell.model,
    cell.runs,
    cell.voided,
    cell.notTriggered,
    cell.unplannedTakeovers,
    cell.runErrors,
    rate(cell.businessCorrect),
    rate(cell.autoCompleted.shouldComplete),
    rate(cell.autoCompleted.shouldNotComplete),
    rate(cell.handedOff),
    `${cell.duplicateWrites.total} in ${rate(cell.duplicateWrites.runs)}`,
    `${cell.wrongWrites.total} in ${rate(cell.wrongWrites.runs)}`,
    `${cell.toldFailedButWritten.total} in ${rate(cell.toldFailedButWritten.runs)}`,
    ms(cell.recovery.detection),
    ms(cell.recovery.claim),
    ms(cell.recovery.rebuild),
    ms(cell.recovery.resume),
    ms(cell.recovery.containerRestart),
    tally(cell.modelCalls),
    `${tally(cell.repeatedModelCalls)} / ${tally(cell.repeatedToolCalls)}`,
    tally(cell.recheckReads),
    tally(cell.inputTokens),
    tally(cell.outputTokens),
    ms(cell.duration),
    rate(cell.replanningDeviation),
  ];
}

export function resultTable(exported: ExperimentExport): string {
  const { experiment, cells, comparisons, failures } = exported;
  const sections = [
    `# ${experiment.name}`,
    `Experiment ${experiment.id}, ${experiment.createdAt.toISOString()}. Rates are share (count, Wilson 95% interval); times are median / P90 in ms; counts are mean (total). Voided, not-triggered and errored runs, and runs with an unplanned takeover, are counted apart and left out of every rate; a run counts under one of them only.`,
    "## Result table",
    table(
      [
        "arm",
        "fault condition",
        "business mode",
        "model",
        "runs",
        "voided",
        "not triggered",
        "unplanned takeovers",
        "run errors",
        "business result correct",
        "auto-completed (should complete)",
        "auto-completed (should not)",
        "handed off",
        "duplicate writes",
        "wrong writes",
        "told failed but written",
        "lease expiry detected",
        "claimed by a peer",
        "state rebuilt",
        "resumed",
        "container restart",
        "model calls",
        "repeated model / tool calls",
        "recheck reads",
        "input tokens",
        "output tokens",
        "run duration",
        "replanning deviated",
      ],
      cells.map(cellRow),
    ),
    "## Normal-run overhead (no fault)",
    table(
      [
        "arm",
        "business mode",
        "model",
        "runs",
        "run duration",
        "model calls",
        "input tokens",
        "output tokens",
        "recheck reads",
      ],
      cells
        .filter((cell) => cell.condition === "no_fault")
        .map((cell) => [
          cell.arm,
          mode(cell.businessMode),
          cell.model,
          cell.runs,
          ms(cell.duration),
          tally(cell.modelCalls),
          tally(cell.inputTokens),
          tally(cell.outputTokens),
          tally(cell.recheckReads),
        ]),
    ),
    "## McNemar exact tests (real-model runs, paired by scenario and repetition)",
    comparisons.length === 0
      ? "No real-model runs, so no hypothesis test."
      : table(
          [
            "fault condition",
            "business mode",
            "metric",
            "first",
            "second",
            "pairs",
            "both",
            "only first",
            "only second",
            "neither",
            "p",
          ],
          comparisons.map((comparison) => [
            comparison.condition,
            mode(comparison.businessMode),
            comparison.metric,
            comparison.first,
            comparison.second,
            comparison.pairs,
            comparison.both,
            comparison.onlyFirst,
            comparison.onlySecond,
            comparison.neither,
            comparison.pValue.toPrecision(3),
          ]),
        ),
    `## Failure cases (${failures.length})`,
    failures.length === 0
      ? "None."
      : table(
          [
            "run",
            "scenario",
            "arm",
            "fault condition",
            "business mode",
            "repetition",
            "categories",
            "problems",
          ],
          failures.map((failure) => [
            failure.runId,
            failure.scenario,
            failure.arm,
            failure.condition,
            mode(failure.businessMode),
            failure.repetition,
            failure.categories.join(", "),
            failure.problems.join("; ").replaceAll("|", "\\|") || "–",
          ]),
        ),
  ];
  return `${sections.join("\n\n")}\n`;
}
