import { Fragment, type KeyboardEvent, type MouseEvent, useEffect, useRef } from "react";
import type { ConfirmationCardState } from "../conversation/cards.ts";
import type { Draft } from "../conversation/draft.ts";
import type { Message } from "../task-api.ts";
import { ConfirmationCard } from "./confirmation-card.tsx";
import { QuestionCard } from "./question-card.tsx";

interface MessageListProps {
  messages: readonly Message[];
  draft: Draft | null;
  cardStates: ReadonlyMap<number, ConfirmationCardState>;
  answerable: boolean;
  showsTurns: boolean;
  selectedTurn: number | null;
  onSelectTurn(turn: number): void;
  onAnswer(content: string): void;
  onConfirm(request: Message): void;
  onAmend(): void;
}

function TurnDivider({ turn, onSelect }: { turn: number; onSelect(): void }) {
  return (
    <button
      type="button"
      onClick={onSelect}
      title="在时间线中定位这一轮"
      className="flex w-full cursor-pointer items-center gap-2 self-center border-0 bg-transparent p-0 text-sm text-mute before:flex-1 before:border-t before:border-dashed before:border-line before:content-[''] after:flex-1 after:border-t after:border-dashed after:border-line after:content-[''] hover:text-info-ink"
    >
      第 {turn} 轮
    </button>
  );
}

const bubble = "max-w-[82%] whitespace-pre-wrap rounded-2xl px-3 py-2 leading-relaxed";
const customerBubble = `${bubble} self-end rounded-br-sm bg-info text-panel`;
const agentBubble = `${bubble} self-start rounded-bl-sm border border-line bg-panel`;
const selectable = "cursor-pointer hover:ring-2 hover:ring-soft-info";

export function MessageList({
  messages,
  draft,
  cardStates,
  answerable,
  showsTurns,
  selectedTurn,
  onSelectTurn,
  onAnswer,
  onConfirm,
  onAmend,
}: MessageListProps) {
  function select(turn: number) {
    return (event: MouseEvent | KeyboardEvent) => {
      const onControl = event.target instanceof Element && event.target.closest("button") !== null;
      const pressed = !("key" in event) || event.key === "Enter";
      if (!onControl && pressed) {
        onSelectTurn(turn);
      }
    };
  }

  const bottom = useRef<HTMLDivElement>(null);
  const latest = messages.at(-1);

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-auto p-3.5">
      {messages.length === 0 && draft === null && (
        <p className="m-0 self-start text-sm text-mute">照着场景里的顾客台词，发出第一条消息。</p>
      )}
      {messages.map((message, index) => {
        const { payload } = message;
        const newTurn = messages[index - 1]?.turn !== message.turn;
        return (
          <Fragment key={`${message.turn}:${message.seq}`}>
            {showsTurns && newTurn && (
              <TurnDivider turn={message.turn} onSelect={() => onSelectTurn(message.turn)} />
            )}
            <article
              onClick={showsTurns ? select(message.turn) : undefined}
              onKeyDown={showsTurns ? select(message.turn) : undefined}
              className={`${message.role === "customer" ? customerBubble : agentBubble} ${showsTurns ? selectable : ""} ${showsTurns && message.turn === selectedTurn ? "ring-2 ring-info" : ""}`}
            >
              {message.content}
              {payload?.kind === "question" && payload.options !== undefined && (
                <QuestionCard
                  options={payload.options}
                  answerable={answerable && message === latest}
                  onChoose={onAnswer}
                />
              )}
              {payload?.kind === "confirmation_request" && (
                <ConfirmationCard
                  fields={payload.fields ?? []}
                  state={cardStates.get(message.seq) ?? "superseded"}
                  answerable={answerable}
                  onConfirm={() => onConfirm(message)}
                  onAmend={onAmend}
                />
              )}
              {payload?.kind === "waiting_external" && (
                <p className="m-0 mt-1 text-sm text-warn-ink">业务服务恢复后，Agent 会接着处理。</p>
              )}
            </article>
          </Fragment>
        );
      })}
      {draft !== null && (
        <div className={`${bubble} self-start border border-dashed border-info/50 bg-panel`}>
          {draft.text}
          <span className="mt-1 block text-sm text-mute">草稿 · 生成中</span>
        </div>
      )}
      <div ref={bottom} />
    </div>
  );
}
