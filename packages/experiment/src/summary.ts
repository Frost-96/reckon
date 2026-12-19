import type { Arm, LeaseTiming } from "@reckon/kernel";
import { canonicalJson } from "@reckon/shared";
import type {
  BusinessMode,
  FaultCondition,
  OutcomeCategory,
  RecoveryRecord,
  RunModelKind,
  RunRecord,
} from "./run-record.ts";
import {
  mcnemarExact,
  type RateInterval,
  type Spread,
  spread,
  wilsonInterval,
} from "./statistics.ts";

export interface Tally {
  total: number;
  mean: number;
}

export interface CountedWrites {
  total: number;
  runs: RateInterval | null;
}

export interface WritesInUnplannedTakeovers {
  duplicate: number;
  wrong: number;
  toldFailedButWritten: number;
}

export interface CellSummary {
  arm: Arm;
  condition: FaultCondition;
  businessMode: BusinessMode;
  model: RunModelKind;
  lease: LeaseTiming | null;
  runs: number;
  voided: number;
  notTriggered: number;
  unplannedTakeovers: number;
  unplannedExpiries: number;
  writesInUnplannedTakeovers: WritesInUnplannedTakeovers;
  runErrors: number;
  businessCorrect: RateInterval | null;
  autoCompleted: {
    shouldComplete: RateInterval | null;
    shouldNotComplete: RateInterval | null;
  };
  handedOff: RateInterval | null;
  duplicateWrites: CountedWrites;
  wrongWrites: CountedWrites;
  toldFailedButWritten: CountedWrites;
  recovery: {
    detection: Spread | null;
    claim: Spread | null;
    rebuild: Spread | null;
    resume: Spread | null;
    containerRestart: Spread | null;
  };
  modelCalls: Tally | null;
  inputTokens: Tally | null;
  outputTokens: Tally | null;
  repeatedModelCalls: Tally | null;
  repeatedToolCalls: Tally | null;
  recheckReads: Tally | null;
  duration: Spread | null;
  replanningDeviation: RateInterval | null;
}

const exclusions = ["run_error", "unplanned_takeover", "fault_not_triggered"] as const;
type Exclusion = (typeof exclusions)[number];

const failureCategories = [
  ...exclusions,
  "duplicate_write",
  "wrong_write",
  "told_failed_but_written",
  "handoff_inconsistent",
  "business_mismatch",
  "outcome_mismatch",
] as const;
export type FailureCategory = (typeof failureCategories)[number];

export interface FailureCase {
  runId: string;
  scenario: string;
  arm: Arm;
  condition: FaultCondition;
  businessMode: BusinessMode;
  model: RunModelKind;
  repetition: number;
  outcome: { expected: OutcomeCategory; actual: OutcomeCategory | null };
  categories: FailureCategory[];
  problems: string[];
}

const comparedMetrics = ["businessCorrect", "autoCompleted"] as const;
export type ComparedMetric = (typeof comparedMetrics)[number];

export interface Comparison {
  condition: FaultCondition;
  businessMode: BusinessMode;
  metric: ComparedMetric;
  first: Arm;
  second: Arm;
  pairs: number;
  both: number;
  onlyFirst: number;
  onlySecond: number;
  neither: number;
  pValue: number;
}

export interface ExperimentSummary {
  cells: CellSummary[];
  comparisons: Comparison[];
  failures: FailureCase[];
  runs: RunRecord[];
}

function autoCompleted(run: RunRecord): boolean {
  return run.outcome.actual !== null && run.outcome.actual !== "handed_off";
}

const tested: { metric: ComparedMetric; first: Arm; second: Arm }[] = [
  { metric: "businessCorrect", first: "call_checkpoint", second: "turn_rerun" },
  { metric: "autoCompleted", first: "call_checkpoint", second: "handoff_on_failure" },
];

function rateOf(runs: readonly RunRecord[], holds: (run: RunRecord) => boolean) {
  return wilsonInterval(runs.filter(holds).length, runs.length);
}

function tally(values: readonly (number | null)[]): Tally | null {
  const known = values.filter((value): value is number => value !== null);
  if (known.length === 0) {
    return null;
  }
  const total = known.reduce((sum, value) => sum + value, 0);
  return { total, mean: total / known.length };
}

function counted(runs: readonly RunRecord[], count: (run: RunRecord) => number): CountedWrites {
  return {
    total: sumOf(runs, count),
    runs: rateOf(runs, (run) => count(run) > 0),
  };
}

function spreadOf(
  runs: readonly RunRecord[],
  segment: keyof Omit<RecoveryRecord, "faultPoint" | "modelCallsBefore">,
): Spread | null {
  return spread(
    runs.flatMap((run) =>
      run.recoveries.flatMap((recovery) => {
        const value = recovery[segment];
        return value === null ? [] : [value];
      }),
    ),
  );
}

function exclusionOf(run: RunRecord): Exclusion | null {
  if (run.runError !== null) {
    return "run_error";
  }
  if (run.unplannedTakeovers > 0) {
    return "unplanned_takeover";
  }
  return run.triggered ? null : "fault_not_triggered";
}

function sumOf(runs: readonly RunRecord[], count: (run: RunRecord) => number): number {
  return runs.reduce((sum, run) => sum + count(run), 0);
}

function summarizeCell(
  all: readonly RunRecord[],
): Omit<CellSummary, "arm" | "condition" | "businessMode" | "model" | "lease"> {
  const voided = all.filter((run) => run.voided !== null);
  const valid = all.filter((run) => run.voided === null);
  const excludedAs = (exclusion: Exclusion) =>
    valid.filter((run) => exclusionOf(run) === exclusion);
  const excluded = (exclusion: Exclusion) => excludedAs(exclusion).length;
  const takenOverUnplanned = excludedAs("unplanned_takeover");
  const runs = valid.filter((run) => exclusionOf(run) === null);
  const reruns = runs.flatMap((run) =>
    run.replanning.filter((kind) => kind === "kept" || kind === "deviated"),
  );
  return {
    runs: runs.length,
    voided: voided.length,
    notTriggered: excluded("fault_not_triggered"),
    unplannedTakeovers: takenOverUnplanned.length,
    unplannedExpiries: sumOf(takenOverUnplanned, (run) => run.unplannedTakeovers),
    writesInUnplannedTakeovers: {
      duplicate: sumOf(takenOverUnplanned, (run) => run.duplicateWrites),
      wrong: sumOf(takenOverUnplanned, (run) => run.wrongWrites),
      toldFailedButWritten: sumOf(takenOverUnplanned, (run) => run.toldFailedButWritten),
    },
    runErrors: excluded("run_error"),
    businessCorrect: rateOf(runs, (run) => run.businessCorrect),
    autoCompleted: {
      shouldComplete: rateOf(
        runs.filter((run) => run.shouldComplete),
        autoCompleted,
      ),
      shouldNotComplete: rateOf(
        runs.filter((run) => !run.shouldComplete),
        autoCompleted,
      ),
    },
    handedOff: rateOf(runs, (run) => run.outcome.actual === "handed_off"),
    duplicateWrites: counted(runs, (run) => run.duplicateWrites),
    wrongWrites: counted(runs, (run) => run.wrongWrites),
    toldFailedButWritten: counted(runs, (run) => run.toldFailedButWritten),
    recovery: {
      detection: spreadOf(runs, "detectionMs"),
      claim: spreadOf(runs, "claimMs"),
      rebuild: spreadOf(runs, "rebuildMs"),
      resume: spreadOf(runs, "resumeMs"),
      containerRestart: spreadOf(runs, "containerRestartMs"),
    },
    modelCalls: tally(runs.map((run) => run.modelCalls)),
    inputTokens: tally(runs.map((run) => run.inputTokens)),
    outputTokens: tally(runs.map((run) => run.outputTokens)),
    repeatedModelCalls: tally(runs.map((run) => run.repeatedModelCalls)),
    repeatedToolCalls: tally(runs.map((run) => run.repeatedToolCalls)),
    recheckReads: tally(runs.map((run) => run.recheckReads)),
    duration: spread(runs.map((run) => run.durationMs)),
    replanningDeviation: wilsonInterval(
      reruns.filter((kind) => kind === "deviated").length,
      reruns.length,
    ),
  };
}

function groupBy<K>(runs: readonly RunRecord[], keyOf: (run: RunRecord) => K) {
  const groups = new Map<string, { key: K; runs: RunRecord[] }>();
  for (const run of runs) {
    const key = keyOf(run);
    const id = canonicalJson(key);
    const group = groups.get(id) ?? { key, runs: [] };
    group.runs.push(run);
    groups.set(id, group);
  }
  return [...groups.values()];
}

export function failureCategoriesOf(run: RunRecord): FailureCategory[] {
  const exclusion = exclusionOf(run);
  if (exclusion !== null) {
    return [exclusion];
  }
  const categories: FailureCategory[] = [];
  if (run.duplicateWrites > 0) {
    categories.push("duplicate_write");
  }
  if (run.wrongWrites > 0) {
    categories.push("wrong_write");
  }
  if (run.toldFailedButWritten > 0) {
    categories.push("told_failed_but_written");
  }
  if (run.handoffConsistent === false) {
    categories.push("handoff_inconsistent");
  }
  if (!run.businessCorrect && categories.length === 0) {
    categories.push("business_mismatch");
  }
  if (run.outcome.actual !== run.outcome.expected) {
    categories.push("outcome_mismatch");
  }
  return categories;
}

function failureOf(run: RunRecord): FailureCase[] {
  const categories = failureCategoriesOf(run);
  if (categories.length === 0) {
    return [];
  }
  const { runId, scenario, arm, condition, businessMode, model, repetition, outcome, problems } =
    run;
  return [
    {
      runId,
      scenario,
      arm,
      condition,
      businessMode,
      model,
      repetition,
      outcome,
      categories,
      problems,
    },
  ];
}

function holds(metric: ComparedMetric, run: RunRecord): boolean {
  return metric === "businessCorrect" ? run.businessCorrect : autoCompleted(run);
}

function compare(runs: readonly RunRecord[]): Comparison[] {
  const real = runs.filter((run) => run.model === "real");
  return groupBy(real, ({ condition, businessMode }) => ({ condition, businessMode })).flatMap(
    ({ key, runs: inCondition }) =>
      tested.flatMap(({ metric, first, second }) => {
        const unit = (run: RunRecord) => canonicalJson([run.scenario, run.repetition]);
        const seconds = new Map(
          inCondition.filter((run) => run.arm === second).map((run) => [unit(run), run]),
        );
        const pairs = inCondition.flatMap((run) => {
          const other = run.arm === first ? seconds.get(unit(run)) : undefined;
          return other === undefined ? [] : [[holds(metric, run), holds(metric, other)] as const];
        });
        if (pairs.length === 0) {
          return [];
        }
        const count = (a: boolean, b: boolean) =>
          pairs.filter(([x, y]) => x === a && y === b).length;
        const onlyFirst = count(true, false);
        const onlySecond = count(false, true);
        return [
          {
            ...key,
            metric,
            first,
            second,
            pairs: pairs.length,
            both: count(true, true),
            onlyFirst,
            onlySecond,
            neither: count(false, false),
            pValue: mcnemarExact(onlyFirst, onlySecond),
          },
        ];
      }),
  );
}

export function summarizeExperiment(records: readonly RunRecord[]): ExperimentSummary {
  const experimental = records.filter((run) => !run.demo);
  const cells = groupBy(experimental, ({ arm, condition, businessMode, model, lease }) => ({
    arm,
    condition,
    businessMode,
    model,
    lease,
  })).map(({ key, runs }) => ({ ...key, ...summarizeCell(runs) }));
  const valid = experimental.filter((run) => run.voided === null);
  const counted = valid.filter((run) => exclusionOf(run) === null);
  return {
    cells,
    comparisons: compare(counted),
    failures: valid.flatMap(failureOf),
    runs: valid,
  };
}
