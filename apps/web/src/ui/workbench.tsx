import { useMemo, useState } from "react";
import type { StreamStatus } from "../conversation/use-task-conversation.ts";
import { useTaskConversation } from "../conversation/use-task-conversation.ts";
import { orderLinesOf } from "../demo/demo.ts";
import { useDemoControls } from "../demo/use-demo.ts";
import { groupTurns, timelineMarks, writeIntentsOf } from "../timeline/timeline.ts";
import { useView } from "../workbench/use-view.ts";
import { panelsOf } from "../workbench/view.ts";
import { BusinessPanel } from "./business-panel.tsx";
import { Chip } from "./chip.tsx";
import { ConversationPanel } from "./conversation-panel.tsx";
import { DemoBar } from "./demo-bar.tsx";
import { PageHeader } from "./page-header.tsx";
import { TaskStateChip } from "./task-state-chip.tsx";
import { TimelinePanel } from "./timeline-panel.tsx";
import { ViewSwitch } from "./view-switch.tsx";
import { WriteIntentPanel } from "./write-intent-panel.tsx";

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
  const { task, missing, failed, stream, messages, timeline } = conversation;
  const [selectedTurn, setSelectedTurn] = useState<number | null>(null);
  const groups = useMemo(() => groupTurns(timeline, messages), [timeline, messages]);
  const marks = useMemo(() => timelineMarks(timeline), [timeline]);
  const intents = useMemo(() => writeIntentsOf(timeline), [timeline]);
  const orderLines = useMemo(() => orderLinesOf(messages, timeline), [messages, timeline]);
  const demo = useDemoControls();
  const [view, switchView] = useView();
  const panels = panelsOf(view, { demo: demo !== undefined && demo !== null });

  return (
    <div className="flex h-full flex-col">
      <PageHeader title="售后 Agent · 工作台">
        {task !== undefined && <TaskStateChip state={task.state} />}
        {task !== undefined && (
          <Chip tone={stream === "open" ? "ok" : "warn"}>{streamLabels[stream]}</Chip>
        )}
        <span className="flex-1" />
        <ViewSwitch view={view} onSwitch={switchView} />
      </PageHeader>
      {task !== undefined && panels.has("demo_controls") && (
        <DemoBar taskId={taskId} orderLines={orderLines} />
      )}
      {missing && (
        <Notice>{`任务 ${taskId} 不存在。请重新运行 pnpm demo:prepare，打开它打印出的链接。`}</Notice>
      )}
      {failed && <Notice>任务 API 暂时连不上，请确认它在运行。</Notice>}
      {task === undefined && !missing && !failed && <Notice>正在加载任务…</Notice>}
      {task !== undefined && (
        <main
          className={
            view === "customer"
              ? "flex min-h-0 flex-1 justify-center px-4 py-3"
              : "grid min-h-0 flex-1 grid-cols-[minmax(22rem,36%)_1fr] gap-3 px-4 py-3"
          }
        >
          <ConversationPanel
            view={view}
            task={task}
            conversation={conversation}
            selectedTurn={selectedTurn}
            onSelectTurn={setSelectedTurn}
          />
          {panels.has("timeline") && (
            <div className="grid min-h-0 grid-rows-[1fr_auto] gap-3">
              <TimelinePanel
                groups={groups}
                marks={marks}
                latestTurn={task.turn}
                selectedTurn={selectedTurn}
                onSelectTurn={setSelectedTurn}
                onFollow={() => setSelectedTurn(null)}
              />
              <div
                className={`grid max-h-56 min-h-0 gap-3 ${panels.has("business") ? "grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]" : "grid-cols-1"}`}
              >
                {panels.has("write_intents") && <WriteIntentPanel intents={intents} />}
                {panels.has("business") && (
                  <BusinessPanel taskId={taskId} timeline={timeline} taskState={task.state} />
                )}
              </div>
            </div>
          )}
        </main>
      )}
    </div>
  );
}
