import { Workbench } from "./workbench.tsx";

function taskOfUrl(): string | null {
  return new URLSearchParams(window.location.search).get("task");
}

export function App() {
  const taskId = taskOfUrl();
  if (taskId === null || taskId === "") {
    return (
      <div className="p-6">
        <h1 className="m-0 mb-2 text-lg">售后 Agent · 工作台</h1>
        <p className="m-0 text-mute">
          还没有打开任务。先运行{" "}
          <code className="font-mono text-ink">pnpm demo:prepare &lt;scenario.json&gt;</code>
          ，再打开它打印出的链接。
        </p>
      </div>
    );
  }
  return <Workbench taskId={taskId} />;
}
