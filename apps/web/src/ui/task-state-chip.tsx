import type { TaskState } from "../task-api.ts";
import { Chip, type Tone } from "./chip.tsx";

const looks: Record<TaskState, { label: string; tone: Tone }> = {
  READY: { label: "待处理", tone: "info" },
  RUNNING: { label: "处理中", tone: "info" },
  WAITING_USER: { label: "等待顾客", tone: "ok" },
  WAITING_EXTERNAL: { label: "等待业务服务恢复", tone: "warn" },
  HANDED_OFF: { label: "已转人工", tone: "bad" },
  CLOSED: { label: "已结束", tone: "mute" },
};

export function TaskStateChip({ state }: { state: TaskState }) {
  const { label, tone } = looks[state];
  return (
    <Chip tone={tone}>
      任务 {label} · {state}
    </Chip>
  );
}
