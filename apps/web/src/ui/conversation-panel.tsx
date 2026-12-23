import { useMemo, useRef, useState } from "react";
import { confirmationCardStates } from "../conversation/cards.ts";
import { composerStatus } from "../conversation/composer.ts";
import type { useTaskConversation } from "../conversation/use-task-conversation.ts";
import type { Task } from "../task-api.ts";
import type { View } from "../workbench/view.ts";
import { CollapseButton } from "./block.tsx";
import { Button } from "./button.tsx";
import { Composer } from "./composer.tsx";
import { MessageList } from "./message-list.tsx";

interface ConversationPanelProps {
  view: View;
  task: Task;
  conversation: ReturnType<typeof useTaskConversation>;
  selectedTurn: number | null;
  onSelectTurn(turn: number): void;
  onCollapse?: () => void;
}

function PanelHeader({ task, onCollapse }: { task: Task; onCollapse: (() => void) | undefined }) {
  return (
    <>
      <header className="flex items-center justify-between gap-2 border-b border-line bg-panel px-3.5 py-2.5 text-lg font-semibold">
        对话工作台 · 以顾客 {task.customerId} 身份
        {onCollapse !== undefined && <CollapseButton onCollapse={onCollapse} />}
      </header>
      <div className="flex justify-between gap-2 border-b border-line bg-panel px-3.5 py-1 text-sm text-mute">
        <span className="font-mono">任务 {task.id}</span>
        <span>点一条消息，右侧定位到它所在的轮次 · 第 {task.turn} 轮</span>
      </div>
    </>
  );
}

function PhoneHeader() {
  return (
    <header className="flex flex-col items-center gap-1 border-b border-line bg-panel px-3.5 pt-2 pb-2.5">
      <span className="h-1.5 w-16 rounded-full bg-line" />
      <span className="text-lg font-semibold">售后客服</span>
    </header>
  );
}

const frameLooks: Record<View, string> = {
  split: "min-w-0 flex-1 rounded-2xl border border-line",
  customer: "h-full w-full max-w-[420px] rounded-[2.25rem] border-[10px] border-ink shadow-xl",
};

export function ConversationPanel({
  view,
  task,
  conversation,
  selectedTurn,
  onSelectTurn,
  onCollapse,
}: ConversationPanelProps) {
  const { messages, draft, sending, send, notice, dismissNotice } = conversation;
  const input = useRef<HTMLInputElement>(null);
  const [amending, setAmending] = useState(false);
  const cardStates = useMemo(() => confirmationCardStates(messages), [messages]);
  const status = composerStatus(task.state, sending);

  function sendMessage(content: string, confirms?: number, sent?: () => void) {
    send(confirms === undefined ? { content } : { content, confirms }, () => {
      setAmending(false);
      sent?.();
    });
  }

  function amend() {
    setAmending(true);
    input.current?.focus();
  }

  return (
    <section className={`flex min-h-0 flex-col overflow-hidden bg-bg ${frameLooks[view]}`}>
      {view === "customer" ? <PhoneHeader /> : <PanelHeader task={task} onCollapse={onCollapse} />}
      {notice !== null && (
        <div className="flex items-center justify-between gap-2 border-b border-bad/30 bg-soft-bad px-3.5 py-1.5 text-sm text-bad-ink">
          <span>{notice}</span>
          <Button onClick={dismissNotice}>知道了</Button>
        </div>
      )}
      <MessageList
        messages={messages}
        draft={draft}
        cardStates={cardStates}
        answerable={status.open}
        showsTurns={view === "split"}
        selectedTurn={selectedTurn}
        onSelectTurn={onSelectTurn}
        onAnswer={(content) => sendMessage(content)}
        onConfirm={(request) => sendMessage("确认", request.seq)}
        onAmend={amend}
      />
      <Composer
        open={status.open}
        hint={status.hint}
        placeholder={amending ? "说明要改什么" : "以顾客身份输入消息"}
        inputRef={input}
        onSend={(content, sent) => sendMessage(content, undefined, sent)}
      />
    </section>
  );
}
