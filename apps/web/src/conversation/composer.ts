import type { TaskState } from "../task-api.ts";

export interface ComposerStatus {
  open: boolean;
  hint: string | null;
}

const hints: Record<Exclude<TaskState, "WAITING_USER">, string> = {
  READY: "Agent 正在处理…",
  RUNNING: "Agent 正在处理…",
  WAITING_EXTERNAL: "业务服务暂时不可用，恢复后 Agent 会接着处理",
  HANDED_OFF: "已转人工",
  CLOSED: "会话已结束",
};

export function composerStatus(state: TaskState, sending: boolean): ComposerStatus {
  if (state !== "WAITING_USER") {
    return { open: false, hint: hints[state] };
  }
  return sending ? { open: false, hint: "正在发送…" } : { open: true, hint: null };
}
