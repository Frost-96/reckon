import { Fragment, useEffect, useRef } from "react";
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
  onAnswer(content: string): void;
  onConfirm(request: Message): void;
  onAmend(): void;
}

function TurnDivider({ turn }: { turn: number }) {
  return (
    <div className="flex w-full items-center gap-2 self-center text-2xs text-mute before:flex-1 before:border-t before:border-dashed before:border-line before:content-[''] after:flex-1 after:border-t after:border-dashed after:border-line after:content-['']">
      第 {turn} 轮
    </div>
  );
}

const bubble = "max-w-[82%] whitespace-pre-wrap rounded-2xl px-3 py-2 leading-relaxed";
const customerBubble = `${bubble} self-end rounded-br-sm bg-info text-panel`;
const agentBubble = `${bubble} self-start rounded-bl-sm border border-line bg-panel`;

export function MessageList({
  messages,
  draft,
  cardStates,
  answerable,
  onAnswer,
  onConfirm,
  onAmend,
}: MessageListProps) {
  const bottom = useRef<HTMLDivElement>(null);
  const latest = messages.at(-1);

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-auto p-3.5">
      {messages.length === 0 && draft === null && (
        <p className="m-0 self-start text-xs text-mute">照着场景里的顾客台词，发出第一条消息。</p>
      )}
      {messages.map((message, index) => {
        const { payload } = message;
        const newTurn = messages[index - 1]?.turn !== message.turn;
        return (
          <Fragment key={`${message.turn}:${message.seq}`}>
            {newTurn && <TurnDivider turn={message.turn} />}
            <div className={message.role === "customer" ? customerBubble : agentBubble}>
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
                <p className="m-0 mt-1 text-xs text-warn">业务服务恢复后，Agent 会接着处理。</p>
              )}
            </div>
          </Fragment>
        );
      })}
      {draft !== null && (
        <div className={`${bubble} self-start border border-dashed border-info/50 bg-panel`}>
          {draft.text}
          <span className="mt-1 block text-2xs text-mute">草稿 · 生成中</span>
        </div>
      )}
      <div ref={bottom} />
    </div>
  );
}
