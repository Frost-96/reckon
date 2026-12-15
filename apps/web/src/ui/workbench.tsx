import type { StreamStatus } from "../conversation/use-task-conversation.ts";
import { useTaskConversation } from "../conversation/use-task-conversation.ts";
import { Chip } from "./chip.tsx";
import { ConversationPanel } from "./conversation-panel.tsx";
import { TaskStateChip } from "./task-state-chip.tsx";

const streamLabels: Record<StreamStatus, string> = {
  connecting: "事件流连接中",
  open: "事件流已连接",
  reconnecting: "事件流中断，正在重连",
};

function Notice({ children }: { children: string }) {
  return <p className="m-0 p-6 text-mute">{children}</p>;
}

export function Workbench({ taskId }: { taskId: string }) {
  const conversation = useTaskConversation(taskId);
  const { task, missing, failed, stream } = conversation;

  return (
    <div className="grid h-full grid-rows-[auto_1fr]">
      <header className="flex flex-wrap items-center gap-2.5 border-b border-line bg-panel px-4 py-2.5">
        <h1 className="m-0 mr-2 text-lg">售后 Agent · 工作台</h1>
        {task !== undefined && <TaskStateChip state={task.state} />}
        {task !== undefined && (
          <Chip tone={stream === "open" ? "ok" : "warn"}>{streamLabels[stream]}</Chip>
        )}
      </header>
      {missing && (
        <Notice>{`任务 ${taskId} 不存在。请重新运行 pnpm demo:prepare，打开它打印出的链接。`}</Notice>
      )}
      {failed && <Notice>任务 API 暂时连不上，请确认它在运行。</Notice>}
      {task === undefined && !missing && !failed && <Notice>正在加载任务…</Notice>}
      {task !== undefined && (
        <main className="grid min-h-0 grid-cols-[minmax(21rem,38%)_1fr] gap-3 px-4 py-3">
          <ConversationPanel task={task} conversation={conversation} />
          <section className="flex min-h-0 flex-col overflow-hidden rounded-2xl border border-line bg-panel">
            <header className="border-b border-line px-3.5 py-2 text-sm font-semibold text-mute">
              单任务执行时间线 · 按轮次
            </header>
            <p className="m-0 p-3.5 text-xs text-mute">时间线尚未接入。</p>
          </section>
        </main>
      )}
    </div>
  );
}
