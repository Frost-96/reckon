export type Arm =
  | "turn_rerun"
  | "call_checkpoint"
  | "handoff_on_failure"
  | "no_verify"
  | "no_recheck";

export type FaultCondition =
  | "no_fault"
  | "brief_unavailability"
  | "crash_after_reads"
  | "lost_response"
  | "late_commit"
  | "crash_between_writes"
  | "prolonged_unavailability"
  | "business_change"
  | "stall"
  | "lost_response_own_application";

export type OutcomeCategory = "auto_completed" | "reconfirmed" | "stopped" | "handed_off";

export type RunModelKind = "scripted" | "replay" | "real";

export interface BusinessMode {
  idempotency: "key" | "none";
  feeCheck: boolean;
}

export interface LeaseTiming {
  seconds: number;
  heartbeatIntervalMs: number;
}

export interface Outcome {
  expected: OutcomeCategory;
  actual: OutcomeCategory | null;
}

export interface RateInterval {
  successes: number;
  trials: number;
  rate: number;
  lower: number;
  upper: number;
}

export interface Spread {
  count: number;
  median: number;
  p90: number;
}

export interface Tally {
  total: number;
  mean: number;
}

export interface CountedWrites {
  total: number;
  runs: RateInterval | null;
}

export type RecoverySegment = "detection" | "claim" | "rebuild" | "resume" | "containerRestart";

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
  writesInUnplannedTakeovers: { duplicate: number; wrong: number; toldFailedButWritten: number };
  runErrors: number;
  businessCorrect: RateInterval | null;
  autoCompleted: { shouldComplete: RateInterval | null; shouldNotComplete: RateInterval | null };
  handedOff: RateInterval | null;
  duplicateWrites: CountedWrites;
  wrongWrites: CountedWrites;
  toldFailedButWritten: CountedWrites;
  recovery: Record<RecoverySegment, Spread | null>;
  modelCalls: Tally | null;
  inputTokens: Tally | null;
  outputTokens: Tally | null;
  repeatedModelCalls: Tally | null;
  repeatedToolCalls: Tally | null;
  recheckReads: Tally | null;
  duration: Spread | null;
  replanningDeviation: RateInterval | null;
}

export type ComparedMetric = "businessCorrect" | "autoCompleted";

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

export type FailureCategory =
  | "run_error"
  | "unplanned_takeover"
  | "fault_not_triggered"
  | "duplicate_write"
  | "wrong_write"
  | "told_failed_but_written"
  | "handoff_inconsistent"
  | "business_mismatch"
  | "outcome_mismatch";

export interface FailureCase {
  runId: string;
  scenario: string;
  arm: Arm;
  condition: FaultCondition;
  businessMode: BusinessMode;
  model: RunModelKind;
  repetition: number;
  outcome: Outcome;
  categories: FailureCategory[];
  problems: string[];
}

export interface RecoveryRecord {
  faultPoint: string;
  detectionMs: number | null;
  claimMs: number | null;
  rebuildMs: number | null;
  resumeMs: number | null;
  containerRestartMs: number | null;
  modelCallsBefore: number | null;
}

export type Replanning = "no_confirmation" | "kept" | "deviated" | "no_write";

export interface RunRecord {
  runId: string;
  scenario: string;
  shouldComplete: boolean;
  arm: Arm;
  condition: FaultCondition;
  businessMode: BusinessMode;
  model: RunModelKind;
  lease: LeaseTiming | null;
  repetition: number;
  demo: boolean;
  voided: { turn: number; modelCall: number } | null;
  triggered: boolean;
  unplannedTakeovers: number;
  outcome: Outcome;
  businessCorrect: boolean;
  duplicateWrites: number;
  wrongWrites: number;
  toldFailedButWritten: number;
  handoffConsistent: boolean | null;
  recoveries: RecoveryRecord[];
  modelCalls: number;
  inputTokens: number | null;
  outputTokens: number | null;
  repeatedModelCalls: number;
  repeatedToolCalls: number;
  recheckReads: number;
  durationMs: number;
  replanning: Replanning[];
  problems: string[];
  runError: string | null;
}

export interface Experiment {
  id: string;
  name: string;
  settings: unknown;
  createdAt: string;
}

export interface ListedExperiment extends Experiment {
  runs: number;
}

export interface ExperimentExport {
  experiment: Experiment;
  cells: CellSummary[];
  comparisons: Comparison[];
  failures: FailureCase[];
  runs: RunRecord[];
}
