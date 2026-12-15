import type { DispositionKind, LeaseEventKind, WriteIntentState } from "../task-api.ts";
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
  fenced: { label: "旧持有者被隔离", tone: "warn" },
};
