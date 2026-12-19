import type { ReactNode } from "react";
import { conditionLabels, resultPage } from "../experiment/result-tables.ts";
import { useExperiment } from "../experiment/use-experiment.ts";
import { TaskApiError } from "../task-api.ts";
import { EfficiencyChart } from "./efficiency-chart.tsx";
import { LeaseSweepChart } from "./lease-sweep-chart.tsx";
import { ShownTableView } from "./shown-table.tsx";

function Section({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="m-0 text-lg">{title}</h2>
      {note !== undefined && <p className="m-0 max-w-4xl text-xs text-mute">{note}</p>}
      {children}
    </section>
  );
}

export function ExperimentPage({ experimentId }: { experimentId: string }) {
  const { exported, error } = useExperiment(experimentId);

  if (error instanceof TaskApiError && error.code === "EXPERIMENT_NOT_FOUND") {
    return <p className="m-0 p-6 text-mute">{`实验 ${experimentId} 不存在。`}</p>;
  }
  if (error !== null) {
    return <p className="m-0 p-6 text-mute">任务 API 暂时连不上，请确认它在运行。</p>;
  }
  if (exported === undefined) {
    return <p className="m-0 p-6 text-mute">正在加载实验结果…</p>;
  }

  const page = resultPage(exported);
  const { experiment } = exported;

  return (
    <div className="flex flex-col gap-6 px-4 py-4">
      <header className="flex flex-col gap-1">
        <a href="?" className="text-xs text-info">
          ← 全部实验
        </a>
        <h1 className="m-0 text-lg">{experiment.name}</h1>
        <p className="m-0 text-xs text-mute">
          <span className="font-mono">{experiment.id}</span> ·{" "}
          {new Date(experiment.createdAt).toLocaleString("zh-CN")} · {exported.runs.length}{" "}
          次未作废运行
        </p>
      </header>

      <Section
        title="效率收益：重复调用随故障前已完成调用数的变化"
        note="每个点是一个实验组在“故障前已完成这么多次模型调用”的运行上的平均重复调用数；两条线之间的距离就是调用级检查点省下的调用。只画三个主实验组、计入比率的运行，租约扫描的运行不在其中。"
      >
        <EfficiencyChart runs={exported.runs} />
      </Section>

      <Section
        title="结果表"
        note="比率为 占比 (次数, Wilson 95% 区间)；耗时为 中位数 / P90（ms）；计数为每次运行的均值，下方小字为总数。作废、故障未触发、运行错误和有计划外接管的运行单独计数，不进任何比率。"
      >
        {page.groups.length === 0 && <p className="m-0 text-mute">本次实验没有记下运行。</p>}
        {page.groups.map(({ condition, table }) => (
          <div key={condition} className="flex flex-col gap-1">
            <h3 className="m-0 text-base">
              {conditionLabels[condition]}{" "}
              <span className="font-mono text-xs font-normal text-mute">{condition}</span>
            </h3>
            <ShownTableView table={table} label={`结果表：${conditionLabels[condition]}`} />
          </div>
        ))}
      </Section>

      <Section title="正常运行开销（无故障）">
        <ShownTableView table={page.overhead} label="正常运行开销" />
      </Section>

      <Section
        title="租约扫描"
        note="误判即没有计划故障可以解释的租约过期。误判数要连同运行错误一起读：两者都为 0 时，误判数才是这一格的实数。恢复耗时与运行耗时不含有误判的运行。"
      >
        <LeaseSweepChart cells={exported.cells} />
        <ShownTableView table={page.leaseSweep} label="租约扫描" />
      </Section>

      <Section title="McNemar 精确检验" note="只对真实模型运行做，按“场景 × 第几次重复”配对。">
        {page.comparisons.rows.length === 0 ? (
          <p className="m-0 text-mute">没有真实模型运行，不做假设检验。</p>
        ) : (
          <ShownTableView table={page.comparisons} label="McNemar 精确检验" />
        )}
      </Section>

      <Section title={`失败案例（${page.failures.rows.length}）`}>
        {page.failures.rows.length === 0 ? (
          <p className="m-0 text-mute">没有。</p>
        ) : (
          <ShownTableView table={page.failures} label="失败案例" />
        )}
      </Section>
    </div>
  );
}
