import { useState } from "react";
import type { CellSummary } from "../experiment/experiment-api.ts";
import {
  leaseSweepBars,
  type StackedSegment,
  type SweepChart,
  stackedSegments,
} from "../experiment/lease-sweep-bars.ts";
import { conditionLabels, segmentLabels } from "../experiment/result-tables.ts";
import { HitArea } from "./hit-area.tsx";

const segmentFills: Record<StackedSegment, string> = {
  detection: "fill-segment-1",
  claim: "fill-segment-2",
  rebuild: "fill-segment-3",
  resume: "fill-segment-4",
};

const segmentSwatches: Record<StackedSegment, string> = {
  detection: "bg-segment-1",
  claim: "bg-segment-2",
  rebuild: "bg-segment-3",
  resume: "bg-segment-4",
};

const width = 420;
const height = 240;
const margin = { top: 16, right: 16, bottom: 36, left: 52 };
const plotWidth = width - margin.left - margin.right;
const plotHeight = height - margin.top - margin.bottom;
const barWidth = 24;
const gap = 2;

function niceCeiling(value: number): number {
  if (value <= 1) {
    return 1;
  }
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const step = [1, 2, 2.5, 5, 10].find((candidate) => candidate * magnitude >= value) ?? 10;
  return step * magnitude;
}

function seconds(ms: number): string {
  return ms === 0 ? "0 s" : `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 1)} s`;
}

function StackedColumns({ chart }: { chart: SweepChart }) {
  const [hovered, setHovered] = useState<number | null>(null);
  const totals = chart.bars.map((bar) => bar.segments.reduce((sum, { median }) => sum + median, 0));
  const yMax = niceCeiling(Math.max(...totals));
  const yOf = (ms: number) => margin.top + plotHeight - (ms / yMax) * plotHeight;
  const band = plotWidth / chart.bars.length;
  const hoveredBar = hovered === null ? undefined : chart.bars[hovered];

  return (
    <figure className="m-0 flex w-full max-w-md flex-col gap-1">
      <figcaption className="text-sm font-semibold">{conditionLabels[chart.condition]}</figcaption>
      <div className="relative w-full max-w-md">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="block h-auto w-full"
          role="img"
          aria-label={`${conditionLabels[chart.condition]}：各租约时长下恢复四段耗时的中位数`}
        >
          {[0, yMax / 2, yMax].map((tick) => (
            <g key={tick}>
              <line
                x1={margin.left}
                x2={margin.left + plotWidth}
                y1={yOf(tick)}
                y2={yOf(tick)}
                className="stroke-line"
                strokeWidth={1}
              />
              <text
                x={margin.left - 6}
                y={yOf(tick)}
                dy="0.32em"
                textAnchor="end"
                className="fill-mute text-2xs"
              >
                {seconds(tick)}
              </text>
            </g>
          ))}
          {chart.bars.map((bar, index) => {
            const x = margin.left + band * index + (band - barWidth) / 2;
            let base = 0;
            return (
              <g key={bar.seconds}>
                {bar.segments.map(({ segment, median }) => {
                  const top = yOf(base + median);
                  const bottom = yOf(base);
                  base += median;
                  const heightOf = Math.max(0, bottom - top - gap);
                  return heightOf === 0 ? null : (
                    <rect
                      key={segment}
                      x={x}
                      y={top}
                      width={barWidth}
                      height={heightOf}
                      className={segmentFills[segment]}
                    />
                  );
                })}
                <text
                  x={x + barWidth / 2}
                  y={yOf(totals[index] ?? 0) - 4}
                  textAnchor="middle"
                  className="fill-ink text-2xs"
                >
                  {seconds(totals[index] ?? 0)}
                </text>
                <text
                  x={x + barWidth / 2}
                  y={margin.top + plotHeight + 14}
                  textAnchor="middle"
                  className="fill-mute text-2xs"
                >
                  租约 {bar.seconds} s
                </text>
              </g>
            );
          })}
        </svg>
        {chart.bars.map((bar, index) => (
          <HitArea
            key={bar.seconds}
            box={{ x: margin.left + band * index, y: margin.top, width: band, height: plotHeight }}
            within={{ width, height }}
            label={`租约 ${bar.seconds} s`}
            onEnter={() => setHovered(index)}
            onLeave={() => setHovered(null)}
          />
        ))}
        {hoveredBar !== undefined && (
          <div
            role="status"
            className="pointer-events-none absolute top-2 right-2 rounded-md border border-line bg-panel px-2.5 py-1.5 text-xs shadow-sm"
          >
            <div className="mb-1 font-semibold">
              租约 {hoveredBar.seconds} s · {hoveredBar.runs} 次运行
            </div>
            {hoveredBar.segments.map(({ segment, median }) => (
              <div key={segment} className="flex items-center gap-1.5">
                <span className={`inline-block h-2 w-2 rounded-sm ${segmentSwatches[segment]}`} />
                {segmentLabels[segment]}：{Math.round(median)} ms
              </div>
            ))}
          </div>
        )}
      </div>
    </figure>
  );
}

export function LeaseSweepChart({ cells }: { cells: readonly CellSummary[] }) {
  const charts = leaseSweepBars(cells);
  if (charts.length === 0) {
    return null;
  }
  return (
    <div className="flex flex-col gap-2">
      <ul className="m-0 flex list-none flex-wrap gap-3 p-0 text-xs">
        {stackedSegments.map((segment) => (
          <li key={segment} className="flex items-center gap-1.5">
            <span className={`inline-block h-2.5 w-2.5 rounded-sm ${segmentSwatches[segment]}`} />
            {segmentLabels[segment]}
          </li>
        ))}
      </ul>
      <p className="m-0 text-xs text-mute">
        每段取各自的中位数再叠起来，柱高不等于总恢复耗时的中位数；有计划外接管的运行不进恢复耗时。
      </p>
      <div className="flex flex-wrap gap-6">
        {charts.map((chart) => (
          <StackedColumns key={chart.condition} chart={chart} />
        ))}
      </div>
    </div>
  );
}
