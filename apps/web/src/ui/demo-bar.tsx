import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { demoRefusalOf, type OrderLine } from "../demo/demo.ts";
import { type DemoControls, planFault } from "../demo/demo-api.ts";
import { businessChangingControls, useDemoControls } from "../demo/use-demo.ts";
import { toneInks } from "./looks.ts";

const faultPointLabels: Record<string, string> = {
  after_read_before_checkpoint: "读到结果后、写检查点前",
  after_prepared: "写入意图 PREPARED 后、发出前",
  after_sent: "写请求标为 SENT 后",
  after_write_confirmed: "写入确认后",
  after_unknown: "写入结果未知后",
  mid_model_stream: "模型流式输出中",
};

const effectLabels: Record<string, string> = {
  crash: "杀掉执行进程",
  stall: "假死与苏醒",
};

type FaultPlanState = "planned" | "triggered";

const faultPlanNotes: Record<FaultPlanState, string> = {
  planned: "已安排",
  triggered: "已触发",
};

function faultNote(state: FaultPlanState | undefined, point: string): string {
  return state === undefined ? point : faultPlanNotes[state];
}

const writeEndpoints = ["create_aftersales", "create_return_shipment"] as const;

interface Notice {
  tone: "ok" | "bad";
  text: string;
}

interface ControlButtonProps {
  label: ReactNode;
  note: string;
  disabled?: boolean;
  onClick(): void;
}

function ControlButton({ label, note, disabled = false, onClick }: ControlButtonProps) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="cursor-pointer rounded-lg border border-exp-line bg-panel px-2.5 py-1 text-left text-sm disabled:cursor-not-allowed disabled:opacity-60"
    >
      {label}
      <small className="block text-sm text-mute">{note}</small>
    </button>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="text-sm font-semibold text-exp-ink">{title}</span>
      {children}
    </div>
  );
}

interface DemoBarProps {
  taskId: string;
  orderLines: readonly OrderLine[];
}

function Controls({ taskId, orderLines, controls }: DemoBarProps & { controls: DemoControls }) {
  const [effect, setEffect] = useState(controls.faultEffects[0]);
  const [planned, setPlanned] = useState<ReadonlyMap<string, FaultPlanState>>(new Map());
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const queryClient = useQueryClient();
  const business = businessChangingControls(queryClient, taskId);

  async function act(
    key: string,
    action: () => Promise<unknown>,
    done: string,
  ): Promise<"done" | "already_planned" | "refused"> {
    setBusy(key);
    setNotice(null);
    try {
      await action();
      setNotice({ tone: "ok", text: done });
      return "done";
    } catch (error) {
      const refusal = demoRefusalOf(error);
      if (refusal.kind === "already_planned") {
        setNotice({ tone: "ok", text: "这个故障点在本次运行里已经安排过，只生效一次。" });
        return "already_planned";
      }
      setNotice({ tone: "bad", text: refusal.message });
      return "refused";
    } finally {
      setBusy(null);
    }
  }

  async function fault(point: string) {
    const label = faultPointLabels[point] ?? point;
    const outcome = await act(
      `fault:${point}`,
      () => planFault(taskId, effect === undefined ? { point } : { point, effect }),
      `已安排：执行到“${label}”时${effectLabels[effect ?? ""] ?? effect}。`,
    );
    if (outcome !== "refused") {
      setPlanned(new Map(planned).set(point, outcome === "done" ? "planned" : "triggered"));
    }
  }

  function otherApplication({ orderId, lineId, quantity }: OrderLine) {
    const id = `AS-DEMO-${Date.now().toString(36).toUpperCase()}`;
    void act(
      `change:${orderId}/${lineId}`,
      () => business.changeBusiness([{ kind: "other_application", id, orderId, lineId, quantity }]),
      `已插入他人对 ${orderId}/${lineId} 的售后申请 ${id}。`,
    );
  }

  function dropResponse(endpoint: string) {
    void act(
      `drop:${endpoint}`,
      () => business.dropWriteResponse(endpoint),
      `已设置：${endpoint} 下一次提交后，业务服务断开连接、不回响应。`,
    );
  }

  return (
    <details
      open
      className="exp-zone group mx-4 mt-2 rounded-xl border-2 border-dashed border-exp px-3 py-1.5"
    >
      <summary className="cursor-pointer text-sm font-semibold text-exp-ink select-none">
        实验环境 · 演示控制（正式实验只走命令行）
        <span className="font-normal group-open:hidden"> · 已收起，点开注入故障</span>
      </summary>
      <div className="flex flex-col gap-1.5 pt-1.5 pb-0.5">
        <Group title="注入故障">
          {controls.faultEffects.map((candidate) => (
            <label key={candidate} className="flex items-center gap-1 text-sm">
              <input
                type="radio"
                name="fault-effect"
                checked={candidate === effect}
                onChange={() => setEffect(candidate)}
              />
              {effectLabels[candidate] ?? candidate}
            </label>
          ))}
          {controls.faultPoints.map((point) => (
            <ControlButton
              key={point}
              label={faultPointLabels[point] ?? point}
              note={faultNote(planned.get(point), point)}
              disabled={planned.has(point) || busy !== null}
              onClick={() => void fault(point)}
            />
          ))}
        </Group>
        <Group title="丢弃写入响应">
          {writeEndpoints.map((endpoint) => (
            <ControlButton
              key={endpoint}
              label={endpoint}
              note="下一次提交后断开连接"
              disabled={busy !== null}
              onClick={() => dropResponse(endpoint)}
            />
          ))}
        </Group>
        <Group title="改动业务状态">
          {orderLines.length === 0 && (
            <span className="text-sm text-mute">
              Agent 提到具体订单行后，这里才能插入他人申请。
            </span>
          )}
          {orderLines.map((line) => (
            <ControlButton
              key={`${line.orderId}/${line.lineId}`}
              label={`他人申请 ${line.orderId}/${line.lineId} × ${line.quantity}`}
              note="他人对同一订单行提交售后申请"
              disabled={busy !== null}
              onClick={() => otherApplication(line)}
            />
          ))}
        </Group>
        {notice !== null && <p className={`m-0 text-sm ${toneInks[notice.tone]}`}>{notice.text}</p>}
      </div>
    </details>
  );
}

export function DemoBar(props: DemoBarProps) {
  const controls = useDemoControls();
  if (controls === undefined || controls === null) {
    return null;
  }
  return <Controls {...props} controls={controls} />;
}
