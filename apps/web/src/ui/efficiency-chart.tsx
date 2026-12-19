import { useMemo, useState } from "react";
import {
  type CurveArm,
  type CurveFilter,
  type CurveMetric,
  curveBusinessModes,
  curveRuns,
  efficiencyCurve,
} from "../experiment/efficiency-curve.ts";
import {
  type FaultCondition,
  faultConditions,
  type RunModelKind,
  type RunRecord,
  runModelKinds,
} from "../experiment/experiment-api.ts";
import { armLabels, conditionLabels, modelLabels, modeText } from "../experiment/result-tables.ts";
import { HitArea } from "./hit-area.tsx";
import { niceCeiling } from "./nice-ceiling.ts";

const armLooks: Record<CurveArm, { stroke: string; fill: string; swatch: string }> = {
  turn_rerun: {
    stroke: "stroke-arm-turn-rerun",
    fill: "fill-arm-turn-rerun",
    swatch: "bg-arm-turn-rerun",
  },
  call_checkpoint: {
    stroke: "stroke-arm-call-checkpoint",
    fill: "fill-arm-call-checkpoint",
    swatch: "bg-arm-call-checkpoint",
  },
  handoff_on_failure: {
    stroke: "stroke-arm-handoff-on-failure",
    fill: "fill-arm-handoff-on-failure",
    swatch: "bg-arm-handoff-on-failure",
  },
};

const metricLabels: Record<CurveMetric, string> = {
  repeatedModelCalls: "重复模型调用（次/运行）",
  repeatedToolCalls: "重复工具调用（次/运行）",
};

const width = 640;
const height = 260;
const margin = { top: 16, right: 132, bottom: 36, left: 44 };
const plotWidth = width - margin.left - margin.right;
const plotHeight = height - margin.top - margin.bottom;

function Select<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange(value: T): void;
}) {
  return (
    <label className="flex items-center gap-1.5 text-xs text-mute">
      {label}
      <select
        value={value}
        onChange={(event) => onChange(event.target.value as T)}
        className="rounded border border-line bg-panel px-1.5 py-0.5 text-xs text-ink"
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

function formatMean(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

export function EfficiencyChart({ runs }: { runs: readonly RunRecord[] }) {
  const plotted = useMemo(() => curveRuns(runs), [runs]);
  const conditions = faultConditions.filter((condition) =>
    plotted.some((run) => run.condition === condition),
  );
  const models = runModelKinds.filter((model) => plotted.some((run) => run.model === model));
  const modes = useMemo(() => curveBusinessModes(runs), [runs]);
  const [modeIndex, setModeIndex] = useState("0");
  const [metric, setMetric] = useState<CurveMetric>("repeatedModelCalls");
  const [condition, setCondition] = useState<FaultCondition | "all">("all");
  const [model, setModel] = useState<RunModelKind | "all">("all");
  const [hovered, setHovered] = useState<number | null>(null);

  const businessMode = modes[Number(modeIndex)] ?? modes[0];

  if (businessMode === undefined) {
    return (
      <p className="m-0 text-xs text-mute">
        本次实验没有计入比率、且记下了故障前模型调用数的主实验组运行（轮次级重跑、调用级检查点恢复、故障即转人工），画不出曲线。
      </p>
    );
  }

  const filter: CurveFilter = {
    metric,
    condition: condition === "all" ? null : condition,
    model: model === "all" ? null : model,
    businessMode,
  };
  const series = efficiencyCurve(runs, filter);
  const xs = [
    ...new Set(series.flatMap((one) => one.points.map((point) => point.callsBefore))),
  ].sort((a, b) => a - b);
  const xMin = xs[0] ?? 0;
  const xMax = xs.at(-1) ?? 1;
  const xSpan = xMax === xMin ? 1 : xMax - xMin;
  const yMax = niceCeiling(Math.max(0, ...series.flatMap((one) => one.points.map((p) => p.mean))));
  const xOf = (calls: number) =>
    margin.left + (xMax === xMin ? plotWidth / 2 : ((calls - xMin) / xSpan) * plotWidth);
  const yOf = (value: number) => margin.top + plotHeight - (value / yMax) * plotHeight;
  const yTicks = [0, yMax / 2, yMax];
  const hoveredPoints =
    hovered === null
      ? []
      : series.flatMap((one) => {
          const point = one.points.find((candidate) => candidate.callsBefore === hovered);
          return point === undefined ? [] : [{ arm: one.arm, point }];
        });
  const endLabels: { arm: CurveArm; x: number; y: number }[] = [];
  for (const one of series) {
    const last = one.points.at(-1);
    if (last === undefined) {
      continue;
    }
    const label = { arm: one.arm, x: xOf(last.callsBefore), y: yOf(last.mean) };
    const collides = endLabels.some(
      (other) => Math.abs(other.y - label.y) < 12 && Math.abs(other.x - label.x) < 120,
    );
    if (!collides) {
      endLabels.push(label);
    }
  }
  const rerun = hoveredPoints.find(({ arm }) => arm === "turn_rerun")?.point;
  const checkpoint = hoveredPoints.find(({ arm }) => arm === "call_checkpoint")?.point;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        <Select<CurveMetric>
          label="指标"
          value={metric}
          onChange={setMetric}
          options={(Object.keys(metricLabels) as CurveMetric[]).map((value) => ({
            value,
            label: metricLabels[value],
          }))}
        />
        <Select<FaultCondition | "all">
          label="故障条件"
          value={condition}
          onChange={setCondition}
          options={[
            { value: "all" as const, label: "全部" },
            ...conditions.map((value) => ({ value, label: conditionLabels[value] })),
          ]}
        />
        <Select<string>
          label="业务模式"
          value={modeIndex}
          onChange={setModeIndex}
          options={modes.map((mode, index) => ({ value: String(index), label: modeText(mode) }))}
        />
        <Select<RunModelKind | "all">
          label="模型"
          value={model}
          onChange={setModel}
          options={[
            { value: "all" as const, label: "全部" },
            ...models.map((value) => ({ value, label: modelLabels[value] })),
          ]}
        />
      </div>
      {series.length === 0 && (
        <p className="m-0 text-xs text-mute">所选故障条件与模型下没有运行。</p>
      )}
      <ul className="m-0 flex list-none flex-wrap gap-3 p-0 text-xs">
        {series.map((one) => (
          <li key={one.arm} className="flex items-center gap-1.5">
            <span className={`inline-block h-0.5 w-4 rounded ${armLooks[one.arm].swatch}`} />
            {armLabels[one.arm]}
          </li>
        ))}
      </ul>
      <div className="relative w-full max-w-3xl">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="block h-auto w-full"
          role="img"
          aria-label={`${metricLabels[metric]}随故障前已完成模型调用数的变化`}
        >
          {yTicks.map((tick) => (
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
                {formatMean(tick)}
              </text>
            </g>
          ))}
          {xs.map((calls) => (
            <text
              key={calls}
              x={xOf(calls)}
              y={margin.top + plotHeight + 14}
              textAnchor="middle"
              className="fill-mute text-2xs"
            >
              {calls}
            </text>
          ))}
          <text
            x={margin.left + plotWidth / 2}
            y={height - 4}
            textAnchor="middle"
            className="fill-mute text-2xs"
          >
            故障前已完成的模型调用数
          </text>
          {hovered !== null && (
            <line
              x1={xOf(hovered)}
              x2={xOf(hovered)}
              y1={margin.top}
              y2={margin.top + plotHeight}
              className="stroke-mute"
              strokeWidth={1}
            />
          )}
          {[...series].reverse().map((one) => (
            <g key={one.arm}>
              <polyline
                points={one.points.map((p) => `${xOf(p.callsBefore)},${yOf(p.mean)}`).join(" ")}
                fill="none"
                className={armLooks[one.arm].stroke}
                strokeWidth={2}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
              {one.points.map((p) => (
                <circle
                  key={p.callsBefore}
                  cx={xOf(p.callsBefore)}
                  cy={yOf(p.mean)}
                  r={4}
                  className={`${armLooks[one.arm].fill} stroke-panel`}
                  strokeWidth={2}
                />
              ))}
            </g>
          ))}
          {endLabels.map(({ arm, x, y }) => (
            <text key={arm} x={x + 8} y={y} dy="0.32em" className="fill-ink text-2xs">
              {armLabels[arm]}
            </text>
          ))}
        </svg>
        {xs.map((calls, index) => {
          const left = index === 0 ? margin.left : (xOf(xs[index - 1] ?? calls) + xOf(calls)) / 2;
          const right =
            index === xs.length - 1
              ? margin.left + plotWidth
              : (xOf(calls) + xOf(xs[index + 1] ?? calls)) / 2;
          return (
            <HitArea
              key={calls}
              box={{ x: left, y: margin.top, width: Math.max(1, right - left), height: plotHeight }}
              within={{ width, height }}
              label={`故障前已完成 ${calls} 次模型调用`}
              onEnter={() => setHovered(calls)}
              onLeave={() => setHovered(null)}
            />
          );
        })}
        {hovered !== null && hoveredPoints.length > 0 && (
          <div
            role="status"
            className={`pointer-events-none absolute top-2 rounded-md border border-line bg-panel px-2.5 py-1.5 text-xs shadow-sm ${xOf(hovered) < width / 2 ? "right-36" : "left-14"}`}
          >
            <div className="mb-1 font-semibold">故障前已完成 {hovered} 次模型调用</div>
            {hoveredPoints.map(({ arm, point }) => (
              <div key={arm} className="flex items-center gap-1.5">
                <span className={`inline-block h-2 w-2 rounded-full ${armLooks[arm].swatch}`} />
                {armLabels[arm]}：{formatMean(point.mean)}（{point.runs} 次运行）
              </div>
            ))}
            {rerun !== undefined && checkpoint !== undefined && (
              <div className="mt-1 text-mute">
                调用级检查点少重复 {formatMean(rerun.mean - checkpoint.mean)} 次
              </div>
            )}
          </div>
        )}
      </div>
      <details className="text-sm">
        <summary className="cursor-pointer text-xs text-mute">曲线数据表</summary>
        <table aria-label="效率曲线数据" className="mt-1 border-collapse text-sm">
          <thead>
            <tr>
              {["实验组", "故障前模型调用数", metricLabels[metric], "运行数"].map((heading) => (
                <th
                  key={heading}
                  scope="col"
                  className="border-b border-line px-2 py-1 text-left text-xs text-mute"
                >
                  {heading}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {series.flatMap((one) =>
              one.points.map((point) => (
                <tr key={`${one.arm}-${point.callsBefore}`}>
                  <td className="border-b border-line px-2 py-1">{armLabels[one.arm]}</td>
                  <td className="border-b border-line px-2 py-1 font-mono">{point.callsBefore}</td>
                  <td className="border-b border-line px-2 py-1 font-mono">
                    {formatMean(point.mean)}
                  </td>
                  <td className="border-b border-line px-2 py-1 font-mono">{point.runs}</td>
                </tr>
              )),
            )}
          </tbody>
        </table>
      </details>
    </div>
  );
}
