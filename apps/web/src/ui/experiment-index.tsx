import { useExperiments } from "../experiment/use-experiment.ts";
import { experimentHref } from "../page.ts";

export function ExperimentIndex() {
  const { experiments, error } = useExperiments();
  return (
    <div className="flex flex-col gap-6 p-6">
      <section>
        <h1 className="m-0 mb-2 text-lg">售后 Agent · 工作台</h1>
        <p className="m-0 text-mute">
          还没有打开任务。先运行{" "}
          <code className="font-mono text-ink">pnpm demo:prepare &lt;scenario.json&gt;</code>
          ，再打开它打印出的链接。
        </p>
      </section>
      <section>
        <h2 className="m-0 mb-2 text-lg">实验结果</h2>
        {error !== null && <p className="m-0 text-mute">任务 API 暂时连不上，请确认它在运行。</p>}
        {experiments?.length === 0 && (
          <p className="m-0 text-mute">
            还没有实验。运行 <code className="font-mono text-ink">pnpm experiment:run</code>。
          </p>
        )}
        {experiments !== undefined && experiments.length > 0 && (
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {experiments.map((experiment) => (
              <li key={experiment.id}>
                <a href={experimentHref(experiment.id)} className="text-info">
                  {experiment.name}
                </a>{" "}
                <span className="text-xs text-mute">
                  {new Date(experiment.createdAt).toLocaleString("zh-CN")} · {experiment.runs}{" "}
                  次运行
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
