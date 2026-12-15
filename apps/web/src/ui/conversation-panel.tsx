import { useMemo, useRef, useState } from "react";
import { confirmationCardStates } from "../conversation/cards.ts";
import { composerStatus } from "../conversation/composer.ts";
import type { useTaskConversation } from "../conversation/use-task-conversation.ts";
import type { Task } from "../task-api.ts";
import { Button } from "./button.tsx";
import { Composer } from "./composer.tsx";
import { MessageList } from "./message-list.tsx";

interface ConversationPanelProps {
  task: Task;
  conversation: ReturnType<typeof useTaskConversation>;
  selectedTurn: number | null;
  onSelectTurn(turn: number): void;
}

export function ConversationPanel({
  task,
  conversation,
  selectedTurn,
  onSelectTurn,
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
    <section className="flex min-h-0 flex-col overflow-hidden rounded-2xl border border-line bg-bg">
      <header className="flex items-center justify-between gap-2 border-b border-line bg-panel px-3.5 py-2.5 font-semibold">
        对话工作台 · 以顾客 {task.customerId} 身份
      </header>
      <div className="flex justify-between gap-2 border-b border-line bg-panel px-3.5 py-1 text-xs text-mute">
        <span className="font-mono">任务 {task.id}</span>
        <span>点一条消息，右侧定位到它所在的轮次 · 第 {task.turn} 轮</span>
      </div>
      {notice !== null && (
        <div className="flex items-center justify-between gap-2 border-b border-bad/30 bg-soft-bad px-3.5 py-1.5 text-xs text-bad">
          <span>{notice}</span>
          <Button onClick={dismissNotice}>知道了</Button>
        </div>
      )}
      <MessageList
        messages={messages}
        draft={draft}
        cardStates={cardStates}
        answerable={status.open}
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
