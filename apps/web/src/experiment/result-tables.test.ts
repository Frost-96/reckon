import { expect, test } from "vitest";
import { efficiencyCurve } from "./efficiency-curve.ts";
import type { ExperimentExport } from "./experiment-api.ts";
import leaseSweepExport from "./fixtures/lease-sweep-export.json" with { type: "json" };
import matrixExport from "./fixtures/matrix-export.json" with { type: "json" };
import { leaseSweepBars } from "./lease-sweep-bars.ts";
import { resultPage, type ShownRow, type ShownTable } from "./result-tables.ts";

type ReadFromJsonFile<T> = T extends string
  ? string
  : T extends object
    ? { [Field in keyof T]: ReadFromJsonFile<T[Field]> }
    : T;

const exported = matrixExport satisfies ReadFromJsonFile<ExperimentExport> as ExperimentExport;
const sweep = leaseSweepExport satisfies ReadFromJsonFile<ExperimentExport> as ExperimentExport;

function column(table: ShownTable, row: ShownRow, heading: string) {
  const index = table.headings.indexOf(heading);
  expect(index, heading).toBeGreaterThanOrEqual(0);
  return row.cells[index];
}

function rowOf(table: ShownTable, arm: string): ShownRow {
  const row = table.rows.find((candidate) => candidate.cells[0]?.text === arm);
  expect(row, arm).toBeDefined();
  return row as ShownRow;
}

test("the result table has one row per exported cell, grouped by fault condition in the export's order, arms A, B, C within each", () => {
  const { groups } = resultPage(exported);

  expect(groups.map((group) => group.condition)).toEqual([
    "no_fault",
    "crash_after_reads",
    "crash_between_writes",
  ]);
  expect(groups.flatMap((group) => group.table.rows)).toHaveLength(exported.cells.length);
  for (const group of groups) {
    expect(group.table.rows.map((row) => row.cells[0]?.text)).toEqual([
      "A 轮次级重跑",
      "B 调用级检查点恢复",
      "C 故障即转人工",
    ]);
  }
});

test("a result row shows the export's rates, recovery times and counts as the evaluator's result table writes them", () => {
  const group = resultPage(exported).groups.find(
    (candidate) => candidate.condition === "crash_between_writes",
  );
  const table = group?.table as ShownTable;
  const rerun = rowOf(table, "A 轮次级重跑");
  const shown = (heading: string) => column(table, rerun, heading)?.text;

  expect(shown("业务模式")).toBe("幂等 key，校验运费");
  expect(shown("模型")).toBe("回放");
  expect(shown("租约")).toBe("执行进程默认");
  const sweptRow = resultPage(sweep).groups[0]?.table as ShownTable;
  expect(column(sweptRow, sweptRow.rows[0] as ShownRow, "租约")?.text).toBe("3 s，心跳 900 ms");
  expect(shown("计入")).toBe("5");
  expect(shown("业务结果正确")).toBe("100% (5/5, 57–100%)");
  expect(shown("自动完成（应办成）")).toBe("100% (5/5, 57–100%)");
  expect(shown("自动完成（不应办成）")).toBe("–");
  expect(shown("转人工")).toBe("0% (0/5, 0–43%)");
  expect(shown("租约过期检测 ms")).toBe("10475 / 10607");
  expect(shown("对等实例认领 ms")).toBe("90 / 284");
  expect(shown("状态重建 ms")).toBe("17 / 20");
  expect(shown("继续执行 ms")).toBe("3 / 3");
  expect(shown("容器重启 ms")).toBe("319 / 341");
  expect(shown("模型调用")).toBe("7.2");
  expect(column(table, rerun, "模型调用")?.detail).toBe("共 36");
  expect(shown("重复模型调用")).toBe("1.0");
  expect(shown("重复工具调用")).toBe("0.0");
  expect(shown("输入 token")).toBe("17540.0");
  expect(column(table, rerun, "输入 token")?.detail).toBe("共 87700");
  expect(shown("运行耗时 ms")).toBe("12184 / 13168");
  expect(shown("重规划偏离")).toBe("0% (0/5, 0–43%)");

  const handoff = rowOf(table, "C 故障即转人工");
  expect(column(table, handoff, "自动完成（应办成）")?.text).toBe("0% (0/5, 0–43%)");
  expect(column(table, handoff, "转人工")?.text).toBe("100% (5/5, 57–100%)");
  expect(column(table, handoff, "重规划偏离")?.text).toBe("–");
});

test("write counts carry a status: none written is ok, and the share of runs they happened in comes from the export", () => {
  const table = resultPage(exported).groups[0]?.table as ShownTable;
  const duplicates = column(table, rowOf(table, "B 调用级检查点恢复"), "重复写入");

  expect(duplicates).toEqual({
    text: "0",
    detail: "发生在 0% (0/5, 0–43%) 的运行里",
    status: "ok",
  });
});

test("a duplicate write turns its count bad and a run left out of the rates turns its count warn", () => {
  const [first] = exported.cells;
  const cell = {
    ...(first as ExperimentExport["cells"][number]),
    notTriggered: 2,
    duplicateWrites: {
      total: 3,
      runs: { successes: 2, trials: 5, rate: 0.4, lower: 0.1176, upper: 0.7693 },
    },
  };
  const table = resultPage({ ...exported, cells: [cell] }).groups[0]?.table as ShownTable;
  const row = table.rows[0] as ShownRow;

  expect(column(table, row, "重复写入")).toEqual({
    text: "3",
    detail: "发生在 40% (2/5, 12–77%) 的运行里",
    status: "bad",
  });
  expect(column(table, row, "故障未触发")).toMatchObject({ text: "2", status: "warn" });
  expect(column(table, row, "作废")).toMatchObject({ text: "0", status: null });
});

test("the normal-run overhead table lists only the no-fault cells", () => {
  const { overhead } = resultPage(exported);

  expect(overhead.rows).toHaveLength(3);
  const checkpoint = rowOf(overhead, "B 调用级检查点恢复");
  expect(column(overhead, checkpoint, "运行耗时 ms")?.text).toBe("1130 / 2405");
  expect(column(overhead, checkpoint, "模型调用")?.text).toBe("6.2");
  expect(column(overhead, checkpoint, "输出 token")?.text).toBe("663.0");
});

test("a matrix without real-model runs or failures has empty comparison, failure and lease sweep tables", () => {
  const page = resultPage(exported);

  expect(page.comparisons.rows).toEqual([]);
  expect(page.failures.rows).toEqual([]);
  expect(page.leaseSweep.rows).toEqual([]);
});

test("the curve counts the same runs as the result table: per arm and fault condition, its runs add up to the cell's", () => {
  for (const cell of exported.cells.filter((candidate) => candidate.condition !== "no_fault")) {
    const series = efficiencyCurve(exported.runs, {
      metric: "repeatedModelCalls",
      condition: cell.condition,
      model: cell.model,
      businessMode: cell.businessMode,
    }).find((candidate) => candidate.arm === cell.arm);
    const runs = series?.points.reduce((sum, point) => sum + point.runs, 0);
    expect(runs, `${cell.arm} ${cell.condition}`).toBe(cell.runs);
  }
});

test("on the sample, turn reruns repeat model calls and call checkpoints repeat none", () => {
  const series = efficiencyCurve(exported.runs, {
    metric: "repeatedModelCalls",
    condition: null,
    model: null,
    businessMode: { idempotency: "key", feeCheck: true },
  });

  expect(series.find((one) => one.arm === "turn_rerun")?.points).toEqual([
    { callsBefore: 2, mean: 2, runs: 3 },
    { callsBefore: 3, mean: 1, runs: 2 },
    { callsBefore: 4, mean: 1, runs: 2 },
    { callsBefore: 5, mean: 1, runs: 1 },
    { callsBefore: 6, mean: 1, runs: 1 },
    { callsBefore: 7, mean: 1, runs: 1 },
  ]);
  expect(
    series.find((one) => one.arm === "call_checkpoint")?.points.every((point) => point.mean === 0),
  ).toBe(true);
});

test("the lease sweep table lists the swept cells shortest lease first, as the evaluator's result table does", () => {
  const { leaseSweep } = resultPage(sweep);

  expect(
    leaseSweep.rows.map((row) => [
      column(leaseSweep, row, "租约")?.text,
      column(leaseSweep, row, "心跳")?.text,
      column(leaseSweep, row, "故障条件")?.text,
    ]),
  ).toEqual([
    ["3 s", "900 ms", "无故障"],
    ["3 s", "900 ms", "两次写入之间崩溃"],
    ["10 s", "3000 ms", "无故障"],
    ["10 s", "3000 ms", "两次写入之间崩溃"],
    ["30 s", "9000 ms", "无故障"],
    ["30 s", "9000 ms", "两次写入之间崩溃"],
  ]);
  const short = leaseSweep.rows[1] as ShownRow;
  expect(column(leaseSweep, short, "租约过期检测 ms")?.text).toBe("3416 / 3533");
  expect(column(leaseSweep, short, "对等实例认领 ms")?.text).toBe("275 / 436");
  expect(column(leaseSweep, short, "运行耗时 ms")?.text).toBe("4937 / 5919");
  expect(column(leaseSweep, short, "误判运行中的重复 / 错误 / 告知失败写入")?.text).toBe(
    "0 / 0 / 0",
  );
});

test("no misjudgment and no run error reads ok; a run error makes zero misjudgments unknown; a misjudgment reads bad", () => {
  const [first] = sweep.cells;
  const cell = first as ExperimentExport["cells"][number];
  const misjudged = (overrides: Partial<typeof cell>) => {
    const { leaseSweep } = resultPage({ ...sweep, cells: [{ ...cell, ...overrides }] });
    return column(leaseSweep, leaseSweep.rows[0] as ShownRow, "误判（计划外租约过期）");
  };

  expect(misjudged({})).toEqual({ text: "0", detail: null, status: "ok" });
  expect(misjudged({ runErrors: 2 })).toEqual({
    text: "0",
    detail: "另有 2 次运行错误未判定，实数未知",
    status: "warn",
  });
  expect(misjudged({ unplannedExpiries: 3, unplannedTakeovers: 2 })).toEqual({
    text: "3",
    detail: null,
    status: "bad",
  });
  expect(misjudged({ unplannedExpiries: 3, unplannedTakeovers: 2, runErrors: 1 })).toEqual({
    text: "3",
    detail: "另有 1 次运行错误未判定，实数可能更多",
    status: "bad",
  });
});

test("the sweep chart stacks the four recovery segments' medians for each lease of the crash condition", () => {
  const charts = leaseSweepBars(sweep.cells);

  expect(charts.map((chart) => chart.condition)).toEqual(["crash_between_writes"]);
  expect(
    charts[0]?.bars.map((bar) => [bar.seconds, Math.round(bar.segments[0]?.median ?? 0)]),
  ).toEqual([
    [3, 3416],
    [10, 10596],
    [30, 30574],
  ]);
});

test("a McNemar comparison row shows the export's pair counts and p value", () => {
  const { comparisons } = resultPage({
    ...exported,
    comparisons: [
      {
        condition: "crash_between_writes",
        businessMode: { idempotency: "none", feeCheck: false },
        metric: "businessCorrect",
        first: "call_checkpoint",
        second: "turn_rerun",
        pairs: 40,
        both: 30,
        onlyFirst: 8,
        onlySecond: 1,
        neither: 1,
        pValue: 0.0390625,
      },
    ],
  });

  expect(comparisons.rows[0]?.cells.map((cell) => cell.text)).toEqual([
    "两次写入之间崩溃",
    "无幂等，不校验运费",
    "业务结果正确",
    "B 调用级检查点恢复",
    "A 轮次级重跑",
    "40",
    "30",
    "8",
    "1",
    "1",
    "0.0391",
  ]);
});

test("a failure case lists its categories and problems; one only left out of the rates is warn, a wrong result is bad", () => {
  const [run] = exported.runs;
  const failure = (categories: ExperimentExport["failures"][number]["categories"]) => ({
    runId: run?.runId ?? "",
    scenario: "test-complete-info-one-line-1",
    arm: "turn_rerun" as const,
    condition: "crash_between_writes" as const,
    businessMode: { idempotency: "key" as const, feeCheck: true },
    model: "replay" as const,
    repetition: 2,
    outcome: { expected: "auto_completed" as const, actual: "handed_off" as const },
    categories,
    problems: ["duplicate aftersales on L1", "outcome handed_off, expected auto_completed"],
  });
  const { failures } = resultPage({
    ...exported,
    failures: [failure(["duplicate_write", "outcome_mismatch"]), failure(["fault_not_triggered"])],
  });

  expect(failures.rows[0]?.cells.map((cell) => cell.text)).toEqual([
    run?.runId,
    "test-complete-info-one-line-1",
    "A 轮次级重跑",
    "两次写入之间崩溃",
    "幂等 key，校验运费",
    "2",
    "重复写入、终态类别不符",
    "duplicate aftersales on L1；outcome handed_off, expected auto_completed",
  ]);
  expect(failures.rows[0]?.cells[6]?.status).toBe("bad");
  expect(failures.rows[1]?.cells[6]).toMatchObject({ text: "故障未触发", status: "warn" });
});
