import type { TimelineEvent } from "../task-api.ts";
import { describeWriteIntentChange } from "../timeline/timeline.ts";
import type { Tone } from "./chip.tsx";
import { dispositionLooks, leaseLooks, writeIntentTones } from "./looks.ts";

interface Described {
  title: string;
  detail: string;
  tone: Tone;
}

function clipped(text: string, length = 120): string {
  return text.length > length ? `${text.slice(0, length)}…` : text;
}

function attemptNote(attempt: number): string {
  return attempt > 1 ? ` · 第 ${attempt} 次尝试` : "";
}

function described(event: TimelineEvent): Described {
  switch (event.kind) {
    case "model_step": {
      const calls = event.toolCalls.map(({ name }) => name).join("、");
      const said = event.content === null ? "" : clipped(event.content);
      const detail = [said, calls === "" ? "" : `调用 ${calls}`].filter(Boolean).join(" · ");
      return {
        title: `模型步骤 #${event.seq}${attemptNote(event.attempt)}`,
        detail,
        tone: event.status === "ok" ? "info" : "bad",
      };
    }
    case "tool_step":
      return {
        title: `工具 · ${event.tool}${attemptNote(event.attempt)}`,
        detail: clipped(event.arguments),
        tone: event.status === "ok" ? "info" : "bad",
      };
    case "write_intent": {
      const error = event.error === null ? "" : ` · ${event.error.code}：${event.error.message}`;
      return {
        title: `写入意图 · ${event.operation}`,
        detail: `${describeWriteIntentChange(event)}${error}`,
        tone: writeIntentTones[event.to],
      };
    }
    case "lease": {
      const { label, tone } = leaseLooks[event.event];
      return { title: label, detail: `执行进程 ${event.owner} · 租约版本 ${event.version}`, tone };
    }
    case "recheck": {
      const { label, tone } = dispositionLooks[event.disposition];
      const changed = event.changes.map(({ tool }) => tool).join("、");
      const reason = event.reason === null ? "" : ` · ${event.reason.message}`;
      return {
        title: `复查 · 处置：${label}`,
        detail: `${changed === "" ? "业务条件没有变化" : `有变化：${changed}`}${reason}`,
        tone,
      };
    }
    case "handoff":
      return { title: "转人工", detail: clipped(event.summary, 200), tone: "bad" };
  }
}

const dots: Record<Tone, string> = {
  ok: "bg-ok",
  warn: "bg-warn",
  bad: "bg-bad",
  info: "bg-info",
  mute: "bg-mute/50",
};

function clockOf(at: string): string {
  const time = new Date(at);
  const seconds = time.toLocaleTimeString("zh-CN", { hour12: false });
  return `${seconds}.${String(time.getMilliseconds()).padStart(3, "0")}`;
}

export function TimelineEventRow({ event }: { event: TimelineEvent }) {
  const { title, detail, tone } = described(event);
  return (
    <li className="grid grid-cols-[5.5rem_0.75rem_1fr] items-start gap-2 border-b border-line/60 py-1.5 last:border-b-0">
      <span className="pt-0.5 font-mono text-2xs text-mute">{clockOf(event.at)}</span>
      <span className={`mt-1.5 size-2.5 rounded-full ${dots[tone]}`} />
      <div className="min-w-0">
        <div className="text-sm font-semibold">{title}</div>
        {detail !== "" && <div className="mt-0.5 break-words text-xs text-mute">{detail}</div>}
      </div>
    </li>
  );
}
