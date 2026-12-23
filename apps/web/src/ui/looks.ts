import type { DispositionKind, LeaseEventKind, WriteIntentState } from "../task-api.ts";
import type { Moment } from "../timeline/timeline.ts";
import type { Tone } from "./chip.tsx";

export const writeIntentTones: Record<WriteIntentState, Tone> = {
  PREPARED: "info",
  SENT: "info",
  CONFIRMED: "ok",
  UNKNOWN: "warn",
  VERIFIED_DONE: "ok",
  VERIFIED_ABSENT: "mute",
  REJECTED: "bad",
  HANDOFF: "bad",
  CANCELLED: "mute",
};

export const dispositionLooks: Record<DispositionKind, { label: string; tone: Tone }> = {
  continue: { label: "继续", tone: "ok" },
  reconfirm: { label: "重新确认", tone: "warn" },
  stop: { label: "停止", tone: "warn" },
  handoff: { label: "转人工", tone: "bad" },
};

export const leaseLooks: Record<LeaseEventKind, { label: string; tone: Tone }> = {
  claimed: { label: "认领租约", tone: "info" },
  expired: { label: "租约过期", tone: "bad" },
  rebuilt: { label: "按步骤日志重建", tone: "ok" },
  resumed: { label: "继续执行", tone: "ok" },
  fenced: { label: "旧持有者被隔离", tone: "bad" },
};

export const momentLooks: Record<Moment["kind"], { label: string; tone: Tone }> = {
  lease_expired: { label: "故障", tone: "bad" },
  fenced: { label: "故障", tone: "bad" },
  write_unknown: { label: "结果未知", tone: "warn" },
  taken_over: { label: "接管", tone: "ok" },
};

export const toneInks: Record<Tone, string> = {
  ok: "text-ok-ink",
  warn: "text-warn-ink",
  bad: "text-bad-ink",
  info: "text-info-ink",
  mute: "text-mute",
};

export const toneDots: Record<Tone, string> = {
  ok: "bg-ok",
  warn: "bg-warn",
  bad: "bg-bad",
  info: "bg-info",
  mute: "bg-mute/50",
};

export const toneBorders: Record<Tone, string> = {
  ok: "border-ok/50",
  warn: "border-warn/50",
  bad: "border-bad/50",
  info: "border-info/50",
  mute: "border-line",
};

export const toneRows: Record<Tone, string> = {
  ok: "border-l-ok bg-soft-ok",
  warn: "border-l-warn bg-soft-warn",
  bad: "border-l-bad bg-soft-bad",
  info: "border-l-info bg-soft-info",
  mute: "border-l-line bg-bg",
};
