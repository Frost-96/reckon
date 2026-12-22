import { call } from "../task-api.ts";

export const arms = [
  "turn_rerun",
  "call_checkpoint",
  "handoff_on_failure",
  "no_verify",
  "no_recheck",
] as const;
export type Arm = (typeof arms)[number];

export const faultConditions = [
  "no_fault",
  "brief_unavailability",
  "crash_after_reads",
  "lost_response",
  "late_commit",
  "crash_between_writes",
  "prolonged_unavailability",
  "business_change",
  "stall",
  "lost_response_own_application",
] as const;
export type FaultCondition = (typeof faultConditions)[number];

export type OutcomeCategory = "auto_completed" | "reconfirmed" | "stopped" | "handed_off";

export const runModelKinds = ["real", "replay", "scripted"] as const;
export type RunModelKind = (typeof runModelKinds)[number];

export interface BusinessMode {
  idempotency: "key" | "none";
  feeCheck: boolean;
}

export interface LeaseTiming {
  seconds: number;
  heartbeatIntervalMs: number;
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

export const recoverySegments = [
  "detection",
  "claim",
  "rebuild",
  "resume",
  "containerRestart",
] as const;
export type RecoverySegment = (typeof recoverySegments)[number];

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
  outcome: { expected: OutcomeCategory; actual: OutcomeCategory | null };
  categories: FailureCategory[];
  problems: string[];
}

export interface RecoveryRecord {
  faultPoint: string;
  modelCallsBefore: number | null;
}

export interface RunRecord {
  runId: string;
  scenario: string;
  arm: Arm;
  condition: FaultCondition;
  model: RunModelKind;
  businessMode: BusinessMode;
  lease: LeaseTiming | null;
  triggered: boolean;
  unplannedTakeovers: number;
  runError: string | null;
  recoveries: RecoveryRecord[];
  repeatedModelCalls: number;
  repeatedToolCalls: number;
}

export interface Experiment {
  id: string;
  name: string;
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

function experimentPath(experimentId?: string): string {
  return experimentId === undefined
    ? "/experiments"
    : `/experiments/${encodeURIComponent(experimentId)}`;
}

export function fetchExperiments(): Promise<ListedExperiment[]> {
  return call(experimentPath());
}

export function fetchExperiment(experimentId: string): Promise<ExperimentExport> {
  return call(experimentPath(experimentId));
}
