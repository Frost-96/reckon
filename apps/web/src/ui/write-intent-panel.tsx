import { Fragment } from "react";
import type { WriteIntentView } from "../timeline/timeline.ts";
import { Chip } from "./chip.tsx";
import { writeIntentTones } from "./looks.ts";

function timeOfDay(at: string): string {
  return new Date(at).toLocaleTimeString("zh-CN", { hour12: false });
}

function resultOf(intent: WriteIntentView): string {
  if (intent.error !== null) {
    return `${intent.error.code}：${intent.error.message}`;
  }
  return intent.result === null || intent.result === undefined ? "" : JSON.stringify(intent.result);
}

function WriteIntentCard({ intent }: { intent: WriteIntentView }) {
  const result = resultOf(intent);
  return (
    <li className="min-w-0 rounded-lg border border-line bg-panel px-2.5 py-2">
      <div className="flex items-center justify-between gap-2 text-sm font-semibold">
        <span>
          {intent.tool} · {intent.operation}
        </span>
        <Chip tone={writeIntentTones[intent.state]}>{intent.state}</Chip>
      </div>
      <div className="mt-0.5 truncate font-mono text-2xs text-mute" title={intent.operationId}>
        {intent.deadline !== null && `截止 ${timeOfDay(intent.deadline)} · `}
        {intent.operationId}
      </div>
      {result !== "" && (
        <div className="mt-0.5 truncate font-mono text-2xs text-mute" title={result}>
          {result}
        </div>
      )}
      <div className="mt-1.5 flex flex-wrap items-center gap-1">
        {intent.history.map(({ eventId, state, change }, index) => (
          <Fragment key={eventId}>
            {index > 0 && <span className="text-2xs text-mute">→</span>}
            {change === "parameters" ? (
              <Chip tone="mute">参数已更新</Chip>
            ) : (
              <Chip tone={writeIntentTones[state]}>{state}</Chip>
            )}
          </Fragment>
        ))}
      </div>
    </li>
  );
}

export function WriteIntentPanel({ intents }: { intents: readonly WriteIntentView[] }) {
  return (
    <section className="min-h-0 overflow-auto rounded-2xl border border-line bg-panel px-3.5 py-2.5">
      <h2 className="m-0 mb-1.5 text-sm font-semibold text-mute">写入意图</h2>
      {intents.length === 0 ? (
        <p className="m-0 text-xs text-mute">还没有写入意图</p>
      ) : (
        <ul className="m-0 grid list-none gap-2 p-0">
          {intents.map((intent) => (
            <WriteIntentCard key={intent.operationId} intent={intent} />
          ))}
        </ul>
      )}
    </section>
  );
}
