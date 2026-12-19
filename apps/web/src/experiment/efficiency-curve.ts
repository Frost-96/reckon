import type { Arm, FaultCondition, RunModelKind, RunRecord } from "./experiment-api.ts";

export const curveArms = ["turn_rerun", "call_checkpoint", "handoff_on_failure"] as const;
export type CurveArm = (typeof curveArms)[number];

export const curveMetrics = ["repeatedModelCalls", "repeatedToolCalls"] as const;
export type CurveMetric = (typeof curveMetrics)[number];

export interface CurveFilter {
  metric: CurveMetric;
  condition: FaultCondition | null;
  model: RunModelKind | null;
}

export interface CurvePoint {
  callsBefore: number;
  mean: number;
  runs: number;
}

export interface CurveSeries {
  arm: CurveArm;
  points: CurvePoint[];
}

function isCurveArm(arm: Arm): arm is CurveArm {
  return (curveArms as readonly Arm[]).includes(arm);
}

function countedInRates(run: RunRecord): boolean {
  return run.runError === null && run.unplannedTakeovers === 0 && run.triggered;
}

function callsBeforeFault(run: RunRecord): number | null {
  return run.recoveries[0]?.modelCallsBefore ?? null;
}

export function curveRuns(runs: readonly RunRecord[]): RunRecord[] {
  return runs.filter(
    (run) =>
      isCurveArm(run.arm) &&
      run.lease === null &&
      countedInRates(run) &&
      callsBeforeFault(run) !== null,
  );
}

export function efficiencyCurve(
  runs: readonly RunRecord[],
  { metric, condition, model }: CurveFilter,
): CurveSeries[] {
  const chosen = curveRuns(runs).filter(
    (run) =>
      (condition === null || run.condition === condition) &&
      (model === null || run.model === model),
  );
  return curveArms.flatMap((arm) => {
    const byCalls = new Map<number, number[]>();
    for (const run of chosen) {
      const callsBefore = callsBeforeFault(run);
      if (run.arm !== arm || callsBefore === null) {
        continue;
      }
      byCalls.set(callsBefore, [...(byCalls.get(callsBefore) ?? []), run[metric]]);
    }
    if (byCalls.size === 0) {
      return [];
    }
    const points = [...byCalls]
      .sort(([a], [b]) => a - b)
      .map(([callsBefore, values]) => ({
        callsBefore,
        mean: values.reduce((sum, value) => sum + value, 0) / values.length,
        runs: values.length,
      }));
    return [{ arm, points }];
  });
}
