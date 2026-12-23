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
import { SplitLayout } from "./split-layout.tsx";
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
      {task !== undefined && !panels.has("timeline") && (
        <main className="flex min-h-0 flex-1 justify-center px-4 py-3">
          <ConversationPanel
            view={view}
            task={task}
            conversation={conversation}
            selectedTurn={selectedTurn}
            onSelectTurn={setSelectedTurn}
          />
        </main>
      )}
      {task !== undefined && panels.has("timeline") && (
        <SplitLayout
          conversation={(collapse) => (
            <ConversationPanel
              view={view}
              task={task}
              conversation={conversation}
              selectedTurn={selectedTurn}
              onSelectTurn={setSelectedTurn}
              onCollapse={collapse}
            />
          )}
          timeline={(collapse) => (
            <TimelinePanel
              groups={groups}
              marks={marks}
              latestTurn={task.turn}
              selectedTurn={selectedTurn}
              onSelectTurn={setSelectedTurn}
              onFollow={() => setSelectedTurn(null)}
              onCollapse={collapse}
            />
          )}
          writeIntents={(collapse) => <WriteIntentPanel intents={intents} onCollapse={collapse} />}
          business={
            panels.has("business")
              ? (collapse) => (
                  <BusinessPanel
                    taskId={taskId}
                    timeline={timeline}
                    taskState={task.state}
                    onCollapse={collapse}
                  />
                )
              : null
          }
        />
      )}
    </div>
  );
}
