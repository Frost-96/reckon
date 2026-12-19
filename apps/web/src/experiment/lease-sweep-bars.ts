import type { CellSummary, FaultCondition } from "./experiment-api.ts";
import { sweptCells } from "./result-tables.ts";

export const stackedSegments = ["detection", "claim", "rebuild", "resume"] as const;
export type StackedSegment = (typeof stackedSegments)[number];

export interface SweepBar {
  seconds: number;
  samples: number;
  segments: { segment: StackedSegment; median: number }[];
}

export interface SweepChart {
  condition: FaultCondition;
  bars: SweepBar[];
}

export function leaseSweepBars(cells: readonly CellSummary[]): SweepChart[] {
  const charts: SweepChart[] = [];
  for (const cell of sweptCells(cells)) {
    if (stackedSegments.every((segment) => cell.recovery[segment] === null)) {
      continue;
    }
    const bar: SweepBar = {
      seconds: cell.lease.seconds,
      samples: cell.recovery.detection?.count ?? 0,
      segments: stackedSegments.map((segment) => ({
        segment,
        median: cell.recovery[segment]?.median ?? 0,
      })),
    };
    const chart = charts.find((candidate) => candidate.condition === cell.condition);
    if (chart === undefined) {
      charts.push({ condition: cell.condition, bars: [bar] });
    } else {
      chart.bars.push(bar);
    }
  }
  return charts;
}
