import {
  type Arm,
  arms,
  type BusinessMode,
  type CellSummary,
  type Comparison,
  type CountedWrites,
  type ExperimentExport,
  type FailureCase,
  type FailureCategory,
  type FaultCondition,
  faultConditions,
  type LeaseTiming,
  type RateInterval,
  type RecoverySegment,
  type RunModelKind,
  type Spread,
  type Tally,
} from "./experiment-api.ts";

export type Status = "ok" | "warn" | "bad";

export interface Shown {
  text: string;
  detail: string | null;
  status: Status | null;
}

export interface ShownRow {
  key: string;
  cells: Shown[];
}

export interface ShownTable {
  headings: string[];
  rows: ShownRow[];
}

export interface ConditionGroup {
  condition: FaultCondition;
  table: ShownTable;
}

export const armLabels: Record<Arm, string> = {
  turn_rerun: "A 轮次级重跑",
  call_checkpoint: "B 调用级检查点恢复",
  handoff_on_failure: "C 故障即转人工",
  no_verify: "B 去掉核验",
  no_recheck: "B 去掉复查",
};

export const conditionLabels: Record<FaultCondition, string> = {
  no_fault: "无故障",
  brief_unavailability: "短暂不可用",
  crash_after_reads: "读结果后、写检查点前崩溃",
  lost_response: "写入成功但响应丢失",
  late_commit: "迟到提交",
  crash_between_writes: "两次写入之间崩溃",
  prolonged_unavailability: "长时间不可用",
  business_change: "故障期间业务状态变化",
  stall: "假死",
  lost_response_own_application: "响应丢失后复查到本任务的申请",
};

export const modelLabels: Record<RunModelKind, string> = {
  scripted: "脚本模型",
  replay: "回放",
  real: "真实模型",
};

const failureLabels: Record<FailureCategory, string> = {
  run_error: "运行错误",
  unplanned_takeover: "计划外接管",
  fault_not_triggered: "故障未触发",
  duplicate_write: "重复写入",
  wrong_write: "错误写入",
  told_failed_but_written: "告知失败但实际已写入",
  handoff_inconsistent: "交接信息与业务库不一致",
  business_mismatch: "业务库断言不符",
  outcome_mismatch: "终态类别不符",
};

export const segmentLabels: Record<RecoverySegment, string> = {
  detection: "租约过期检测",
  claim: "对等实例认领",
  rebuild: "状态重建",
  resume: "继续执行",
  containerRestart: "容器重启",
};

function plain(text: string | number, detail: string | null = null): Shown {
  return { text: String(text), detail, status: null };
}

function hundredths(value: number): number {
  return Math.round(value * 100);
}

export function rateText(interval: RateInterval | null): string {
  if (interval === null) {
    return "–";
  }
  const { rate, successes, trials, lower, upper } = interval;
  return `${hundredths(rate)}% (${successes}/${trials}, ${hundredths(lower)}–${hundredths(upper)}%)`;
}

function rate(interval: RateInterval | null): Shown {
  return plain(rateText(interval));
}

function spread(value: Spread | null): Shown {
  return value === null
    ? plain("–")
    : plain(`${Math.round(value.median)} / ${Math.round(value.p90)}`, `${value.count} 个样本`);
}

function tally(value: Tally | null): Shown {
  return value === null ? plain("–") : plain(value.mean.toFixed(1), `共 ${value.total}`);
}

function excluded(count: number): Shown {
  return { text: String(count), detail: null, status: count > 0 ? "warn" : null };
}

function writes({ total, runs }: CountedWrites): Shown {
  return {
    text: String(total),
    detail: runs === null ? null : `发生在 ${rateText(runs)} 的运行里`,
    status: runs === null ? null : total > 0 ? "bad" : "ok",
  };
}

export function modeText({ idempotency, feeCheck }: BusinessMode): string {
  return `${idempotency === "key" ? "幂等 key" : "无幂等"}，${feeCheck ? "校验运费" : "不校验运费"}`;
}

function leaseText(lease: LeaseTiming | null): string {
  return lease === null
    ? "执行进程默认"
    : `${lease.seconds} s，心跳 ${lease.heartbeatIntervalMs} ms`;
}

function cellKey(cell: CellSummary): string {
  return JSON.stringify([cell.arm, cell.condition, cell.businessMode, cell.model, cell.lease]);
}

function byConditionThenArm(a: CellSummary, b: CellSummary): number {
  return (
    faultConditions.indexOf(a.condition) - faultConditions.indexOf(b.condition) ||
    armOrder(a.arm) - armOrder(b.arm) ||
    (a.lease?.seconds ?? 0) - (b.lease?.seconds ?? 0)
  );
}

function armOrder(arm: Arm): number {
  return arms.indexOf(arm);
}

const resultHeadings = [
  "实验组",
  "业务模式",
  "模型",
  "租约",
  "计入",
  "作废",
  "故障未触发",
  "计划外接管",
  "运行错误",
  "业务结果正确",
  "自动完成（应办成）",
  "自动完成（不应办成）",
  "转人工",
  "重复写入",
  "错误写入",
  "告知失败但实际已写入",
  "租约过期检测 ms",
  "对等实例认领 ms",
  "状态重建 ms",
  "继续执行 ms",
  "容器重启 ms",
  "模型调用",
  "重复模型调用",
  "重复工具调用",
  "复查读",
  "输入 token",
  "输出 token",
  "运行耗时 ms",
  "重规划偏离",
];

function resultRow(cell: CellSummary): ShownRow {
  return {
    key: cellKey(cell),
    cells: [
      plain(armLabels[cell.arm]),
      plain(modeText(cell.businessMode)),
      plain(modelLabels[cell.model]),
      plain(leaseText(cell.lease)),
      plain(cell.runs),
      excluded(cell.voided),
      excluded(cell.notTriggered),
      excluded(cell.unplannedTakeovers),
      excluded(cell.runErrors),
      rate(cell.businessCorrect),
      rate(cell.autoCompleted.shouldComplete),
      rate(cell.autoCompleted.shouldNotComplete),
      rate(cell.handedOff),
      writes(cell.duplicateWrites),
      writes(cell.wrongWrites),
      writes(cell.toldFailedButWritten),
      spread(cell.recovery.detection),
      spread(cell.recovery.claim),
      spread(cell.recovery.rebuild),
      spread(cell.recovery.resume),
      spread(cell.recovery.containerRestart),
      tally(cell.modelCalls),
      tally(cell.repeatedModelCalls),
      tally(cell.repeatedToolCalls),
      tally(cell.recheckReads),
      tally(cell.inputTokens),
      tally(cell.outputTokens),
      spread(cell.duration),
      rate(cell.replanningDeviation),
    ],
  };
}

export function resultGroups(cells: readonly CellSummary[]): ConditionGroup[] {
  const sorted = [...cells].sort(byConditionThenArm);
  return faultConditions.flatMap((condition) => {
    const inCondition = sorted.filter((cell) => cell.condition === condition);
    return inCondition.length === 0
      ? []
      : [{ condition, table: { headings: resultHeadings, rows: inCondition.map(resultRow) } }];
  });
}

export function overheadTable(cells: readonly CellSummary[]): ShownTable {
  return {
    headings: [
      "实验组",
      "业务模式",
      "模型",
      "租约",
      "计入",
      "运行耗时 ms",
      "模型调用",
      "输入 token",
      "输出 token",
      "复查读",
    ],
    rows: cells
      .filter((cell) => cell.condition === "no_fault")
      .sort(byConditionThenArm)
      .map((cell) => ({
        key: cellKey(cell),
        cells: [
          plain(armLabels[cell.arm]),
          plain(modeText(cell.businessMode)),
          plain(modelLabels[cell.model]),
          plain(leaseText(cell.lease)),
          plain(cell.runs),
          spread(cell.duration),
          tally(cell.modelCalls),
          tally(cell.inputTokens),
          tally(cell.outputTokens),
          tally(cell.recheckReads),
        ],
      })),
  };
}

function misjudgments(cell: CellSummary): Shown {
  if (cell.unplannedExpiries > 0) {
    return {
      text: String(cell.unplannedExpiries),
      detail: cell.runErrors > 0 ? `另有 ${cell.runErrors} 次运行错误未判定，实数可能更多` : null,
      status: "bad",
    };
  }
  if (cell.runErrors > 0) {
    return {
      text: "0",
      detail: `另有 ${cell.runErrors} 次运行错误未判定，实数未知`,
      status: "warn",
    };
  }
  return { text: "0", detail: null, status: "ok" };
}

function writesInMisjudgments(cell: CellSummary): Shown {
  const { duplicate, wrong, toldFailedButWritten } = cell.writesInUnplannedTakeovers;
  const total = duplicate + wrong + toldFailedButWritten;
  return {
    text: `${duplicate} / ${wrong} / ${toldFailedButWritten}`,
    detail: null,
    status: cell.unplannedExpiries === 0 ? null : total > 0 ? "bad" : "ok",
  };
}

export function sweptCells(cells: readonly CellSummary[]) {
  return cells
    .flatMap((cell) => (cell.lease === null ? [] : [{ ...cell, lease: cell.lease }]))
    .sort(
      (a, b) =>
        a.lease.seconds - b.lease.seconds ||
        faultConditions.indexOf(a.condition) - faultConditions.indexOf(b.condition),
    );
}

export function leaseSweepTable(cells: readonly CellSummary[]): ShownTable {
  return {
    headings: [
      "故障条件",
      "租约",
      "心跳",
      "计入",
      "作废",
      "故障未触发",
      "运行错误",
      "计划外接管的运行",
      "误判（计划外租约过期）",
      "误判运行中的重复 / 错误 / 告知失败写入",
      "租约过期检测 ms",
      "对等实例认领 ms",
      "状态重建 ms",
      "继续执行 ms",
      "运行耗时 ms",
    ],
    rows: sweptCells(cells).map((cell) => ({
      key: cellKey(cell),
      cells: [
        plain(conditionLabels[cell.condition]),
        plain(`${cell.lease.seconds} s`),
        plain(`${cell.lease.heartbeatIntervalMs} ms`),
        plain(cell.runs),
        excluded(cell.voided),
        excluded(cell.notTriggered),
        excluded(cell.runErrors),
        excluded(cell.unplannedTakeovers),
        misjudgments(cell),
        writesInMisjudgments(cell),
        spread(cell.recovery.detection),
        spread(cell.recovery.claim),
        spread(cell.recovery.rebuild),
        spread(cell.recovery.resume),
        spread(cell.duration),
      ],
    })),
  };
}

const metricLabels: Record<Comparison["metric"], string> = {
  businessCorrect: "业务结果正确",
  autoCompleted: "自动完成",
};

export function comparisonTable(comparisons: readonly Comparison[]): ShownTable {
  return {
    headings: [
      "故障条件",
      "业务模式",
      "指标",
      "前者",
      "后者",
      "配对数",
      "都成立",
      "仅前者",
      "仅后者",
      "都不成立",
      "p",
    ],
    rows: comparisons.map((comparison) => ({
      key: JSON.stringify([
        comparison.condition,
        comparison.businessMode,
        comparison.metric,
        comparison.first,
        comparison.second,
      ]),
      cells: [
        plain(conditionLabels[comparison.condition]),
        plain(modeText(comparison.businessMode)),
        plain(metricLabels[comparison.metric]),
        plain(armLabels[comparison.first]),
        plain(armLabels[comparison.second]),
        plain(comparison.pairs),
        plain(comparison.both),
        plain(comparison.onlyFirst),
        plain(comparison.onlySecond),
        plain(comparison.neither),
        plain(comparison.pValue.toPrecision(3)),
      ],
    })),
  };
}

const exclusions: ReadonlySet<FailureCategory> = new Set([
  "run_error",
  "unplanned_takeover",
  "fault_not_triggered",
]);

function categoriesShown(categories: readonly FailureCategory[]): Shown {
  return {
    text: categories.map((category) => failureLabels[category]).join("、"),
    detail: null,
    status: categories.every((category) => exclusions.has(category)) ? "warn" : "bad",
  };
}

export function failureTable(failures: readonly FailureCase[]): ShownTable {
  return {
    headings: ["运行", "场景", "实验组", "故障条件", "业务模式", "重复", "类别", "问题"],
    rows: failures.map((failure) => ({
      key: failure.runId,
      cells: [
        plain(failure.runId),
        plain(failure.scenario),
        plain(armLabels[failure.arm]),
        plain(conditionLabels[failure.condition]),
        plain(modeText(failure.businessMode)),
        plain(failure.repetition),
        categoriesShown(failure.categories),
        plain(failure.problems.join("；") || "–"),
      ],
    })),
  };
}

export interface ResultPage {
  groups: ConditionGroup[];
  overhead: ShownTable;
  leaseSweep: ShownTable;
  comparisons: ShownTable;
  failures: ShownTable;
}

export function resultPage(exported: ExperimentExport): ResultPage {
  return {
    groups: resultGroups(exported.cells),
    overhead: overheadTable(exported.cells),
    leaseSweep: leaseSweepTable(exported.cells),
    comparisons: comparisonTable(exported.comparisons),
    failures: failureTable(exported.failures),
  };
}
