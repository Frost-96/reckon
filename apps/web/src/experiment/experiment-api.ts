import type { ExperimentExport, ListedExperiment } from "@reckon/api/experiment-wire";
import { call } from "../task-api.ts";

export type * from "@reckon/api/experiment-wire";

export const arms = [
  "turn_rerun",
  "call_checkpoint",
  "handoff_on_failure",
  "no_verify",
  "no_recheck",
] as const;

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

export const runModelKinds = ["real", "replay", "scripted"] as const;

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
