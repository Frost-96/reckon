import type { ReactNode } from "react";
import type { ExperimentExport } from "../experiment/experiment-api.ts";
import { conditionLabels, resultPage } from "../experiment/result-tables.ts";
import { useExperiment } from "../experiment/use-experiment.ts";
import { TaskApiError } from "../task-api.ts";
import { Chip } from "./chip.tsx";
import { EfficiencyChart } from "./efficiency-chart.tsx";
import { LeaseSweepChart } from "./lease-sweep-chart.tsx";
import { PageHeader } from "./page-header.tsx";
import { Panel } from "./panel.tsx";
import { ShownTableView } from "./shown-table.tsx";

function Note({ children }: { children: ReactNode }) {
  return <p className="m-0 mb-2 max-w-4xl text-md text-mute">{children}</p>;
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="m-0 text-md text-mute">{children}</p>;
}

function Results({ exported }: { exported: ExperimentExport }) {
  const page = resultPage(exported);
  return (
    <main className="flex flex-col gap-3 px-4 py-3">
      <Panel title="效率收益 · 重复调用随故障前已完成调用数的变化">
        <Note>
          每个点是一个实验组在“故障前已完成这么多次模型调用”的运行上的平均重复调用数；两条线之间的距离就是调用级检查点省下的调用。只画三个主实验组、计入比率的运行，租约扫描的运行不在其中。
        </Note>
        <EfficiencyChart runs={exported.runs} />
      </Panel>

      <Panel title="结果表">
        <Note>
          比率为 占比 (次数, Wilson 95% 区间)；耗时为 中位数 /
          P90（ms）；计数为每次运行的均值，下方小字为总数。作废、故障未触发、运行错误和有计划外接管的运行单独计数，不进任何比率。
        </Note>
        {page.groups.length === 0 && <Empty>本次实验没有记下运行。</Empty>}
        <div className="flex flex-col gap-3">
          {page.groups.map(({ condition, table }) => (
            <div key={condition} className="flex flex-col gap-1">
              <h3 className="m-0 text-base font-semibold">
                {conditionLabels[condition]}{" "}
                <span className="font-mono text-sm font-normal text-mute">{condition}</span>
              </h3>
              <ShownTableView table={table} label={`结果表：${conditionLabels[condition]}`} />
            </div>
          ))}
        </div>
      </Panel>

      <Panel title="正常运行开销（无故障）">
        <ShownTableView table={page.overhead} label="正常运行开销" />
      </Panel>

      <Panel title="租约扫描">
        <Note>
          误判即没有计划故障可以解释的租约过期。误判数要连同运行错误一起读：两者都为 0
          时，误判数才是这一格的实数。恢复耗时与运行耗时不含有误判的运行。
        </Note>
        <div className="flex flex-col gap-3">
          <LeaseSweepChart cells={exported.cells} />
          <ShownTableView table={page.leaseSweep} label="租约扫描" />
        </div>
      </Panel>

      <Panel title="McNemar 精确检验">
        <Note>只对真实模型运行做，按“场景 × 第几次重复”配对。</Note>
        {page.comparisons.rows.length === 0 ? (
          <Empty>没有真实模型运行，不做假设检验。</Empty>
        ) : (
          <ShownTableView table={page.comparisons} label="McNemar 精确检验" />
        )}
      </Panel>

      <Panel
        title="失败案例"
        badges={
          <Chip tone={page.failures.rows.length === 0 ? "mute" : "warn"}>
            {page.failures.rows.length} 次运行
          </Chip>
        }
      >
        {page.failures.rows.length === 0 ? (
          <Empty>没有。</Empty>
        ) : (
          <ShownTableView table={page.failures} label="失败案例" />
        )}
      </Panel>
    </main>
  );
}

function Notice({ children }: { children: string }) {
  return <p className="m-0 p-6 text-mute">{children}</p>;
}

export function ExperimentPage({ experimentId }: { experimentId: string }) {
  const { exported, error } = useExperiment(experimentId);
  const missing = error instanceof TaskApiError && error.code === "EXPERIMENT_NOT_FOUND";

  return (
    <div className="flex min-h-full flex-col">
      <PageHeader title="售后 Agent · 实验结果">
        {exported !== undefined && (
          <>
            <span className="font-semibold">{exported.experiment.name}</span>
            <Chip tone="mute">{exported.runs.length} 次未作废运行</Chip>
            <span className="text-sm text-mute">
              <span className="font-mono">{exported.experiment.id}</span> ·{" "}
              {new Date(exported.experiment.createdAt).toLocaleString("zh-CN")}
            </span>
          </>
        )}
        <span className="flex-1" />
        <a href="?" className="text-sm text-info-ink">
          全部实验
        </a>
      </PageHeader>
      {missing && <Notice>{`实验 ${experimentId} 不存在。`}</Notice>}
      {error !== null && !missing && <Notice>任务 API 暂时连不上，请确认它在运行。</Notice>}
      {exported === undefined && error === null && <Notice>正在加载实验结果…</Notice>}
      {exported !== undefined && <Results exported={exported} />}
    </div>
  );
}
