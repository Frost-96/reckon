import { useExperiments } from "../experiment/use-experiment.ts";
import { experimentHref } from "../page.ts";
import { Chip } from "./chip.tsx";
import { PageHeader } from "./page-header.tsx";
import { Panel } from "./panel.tsx";

export function ExperimentIndex() {
  const { experiments, error } = useExperiments();
  return (
    <div className="flex min-h-full flex-col">
      <PageHeader title="售后 Agent" />
      <main className="grid gap-3 px-4 py-3 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <Panel title="工作台">
          <p className="m-0 text-sm text-mute">
            还没有打开任务。先运行{" "}
            <code className="font-mono text-ink">pnpm demo:prepare &lt;scenario.json&gt;</code>
            ，再打开它打印出的链接。
          </p>
        </Panel>
        <Panel
          title="实验结果"
          badges={experiments !== undefined && <Chip tone="mute">{experiments.length} 个实验</Chip>}
        >
          {error !== null && (
            <p className="m-0 text-sm text-mute">任务 API 暂时连不上，请确认它在运行。</p>
          )}
          {experiments?.length === 0 && (
            <p className="m-0 text-sm text-mute">
              还没有实验。运行 <code className="font-mono text-ink">pnpm experiment:run</code>。
            </p>
          )}
          {experiments !== undefined && experiments.length > 0 && (
            <ul className="m-0 flex list-none flex-col p-0">
              {experiments.map((experiment) => (
                <li
                  key={experiment.id}
                  className="flex flex-wrap items-center gap-2 border-b border-line py-1.5 last:border-b-0"
                >
                  <a href={experimentHref(experiment.id)} className="text-info-ink">
                    {experiment.name}
                  </a>
                  <Chip tone="mute">{experiment.runs} 次运行</Chip>
                  <span className="text-sm text-mute">
                    {new Date(experiment.createdAt).toLocaleString("zh-CN")}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </main>
    </div>
  );
}
