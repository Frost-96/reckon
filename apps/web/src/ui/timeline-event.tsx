import type { TimelineEvent } from "../task-api.ts";
import { describeWriteIntentChange, type Moment, type TimelineMark } from "../timeline/timeline.ts";
import { Chip, type Tone } from "./chip.tsx";
import {
  dispositionLooks,
  leaseLooks,
  momentLooks,
  toneDots,
  toneInks,
  toneRows,
  writeIntentTones,
} from "./looks.ts";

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

export function instanceName(instance: number): string {
  return `实例 ${instance}`;
}

export function momentTitle(moment: Moment, event: TimelineEvent): string {
  switch (moment.kind) {
    case "lease_expired":
      return `${instanceName(moment.instance)} 失联，租约过期`;
    case "taken_over":
      return `${instanceName(moment.instance)} 接管（接替${instanceName(moment.from)}）`;
    case "fenced": {
      const by = moment.by === null ? "" : `（${instanceName(moment.by)} 已接管）`;
      return `${instanceName(moment.instance)} 假死苏醒，写入被拒${by}`;
    }
    case "write_unknown":
      return `写入结果未知 · ${event.kind === "write_intent" ? event.operation : ""}`;
  }
}

function leaseTitle(event: Extract<TimelineEvent, { kind: "lease" }>, instance: number): string {
  const { label } = leaseLooks[event.event];
  return `${instanceName(instance)} ${label}`;
}

function described(event: TimelineEvent, mark: TimelineMark): Described {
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
      const owner = `执行进程 ${event.owner} · 租约版本 ${event.version}`;
      return {
        title: mark.instance === null ? label : leaseTitle(event, mark.instance),
        detail: event.event === "fenced" ? `${label} · ${owner}` : owner,
        tone,
      };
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

function clockOf(at: string): string {
  const time = new Date(at);
  const seconds = time.toLocaleTimeString("zh-CN", { hour12: false });
  return `${seconds}.${String(time.getMilliseconds()).padStart(3, "0")}`;
}

export function TimelineEventRow({ event, mark }: { event: TimelineEvent; mark: TimelineMark }) {
  const { title, detail, tone } = described(event, mark);
  const emphasis = mark.moment === null ? null : momentLooks[mark.moment.kind];
  const row =
    emphasis === null
      ? "border-l-transparent"
      : `${toneRows[emphasis.tone]} -mx-3 my-1 rounded-r-lg px-3 py-2`;
  return (
    <li
      data-event={event.id}
      className={`grid grid-cols-[7rem_0.75rem_1fr] items-start gap-2.5 border-b border-l-4 border-b-line/60 py-2 last:border-b-0 ${row}`}
    >
      <span className="pt-0.5 font-mono text-sm text-mute">{clockOf(event.at)}</span>
      <span className={`mt-1.5 size-3 rounded-full ${toneDots[tone]}`} />
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          {emphasis !== null && (
            <Chip tone={emphasis.tone} strong>
              {emphasis.label}
            </Chip>
          )}
          <span
            className={
              emphasis === null
                ? "text-base font-semibold"
                : `text-lg font-bold ${toneInks[emphasis.tone]}`
            }
          >
            {mark.moment === null ? title : momentTitle(mark.moment, event)}
          </span>
        </div>
        {detail !== "" && <div className="mt-0.5 break-words text-md text-mute">{detail}</div>}
      </div>
    </li>
  );
}
