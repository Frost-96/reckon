import { canonicalJson } from "@reckon/shared";
import { eq } from "drizzle-orm";
import type { HandoffSituation, HandoffWriteIntent, ToolError } from "./business-package.ts";
import { customerConfirmation } from "./confirmations.ts";
import type { ExecutionQueries, ExecutionTx } from "./db/database.ts";
import { handoffs } from "./db/schema.ts";
import { type Lease, releaseLeases } from "./lease.ts";
import { listUserVisibleMessages } from "./tasks.ts";
import { inconclusive } from "./verification.ts";
import { listWriteIntents, type WriteIntent } from "./write-intents.ts";

// Why a task went to a human, recorded on the task. A write intent handed off gives its own
// reason (its error's code, e.g. VERIFICATION_INCONCLUSIVE); the kernel adds these.
export const modelCallBudgetExceeded = "MODEL_CALL_BUDGET_EXCEEDED";
// handoff_on_failure (arm C) hands off on each of these failures, once it has verified the
// task's writes: the holder's lease ran out (e.g. its process died), a write was left without
// an answer, or the business service stayed unavailable through the retry policy. As a
// handoff's trigger they also name the failure behind a handoff given another reason, e.g. a
// verification that could not tell.
export const leaseExpired = "LEASE_EXPIRED";
export const writeOutcomeUnknown = "WRITE_OUTCOME_UNKNOWN";
export const retriesExhausted = "RETRIES_EXHAUSTED";
// The turn waited for an unavailable business service as long as it may (逻辑时间 6 小时 by
// default); its trigger is RETRIES_EXHAUSTED.
export const externalWaitExceeded = "EXTERNAL_WAIT_EXCEEDED";
// A recheck found the business conditions changed in a way the task cannot cleanly stop at,
// e.g. once a write took effect (the assess hook's reason is the handoff's detail).
export const recheckHandoff = "RECHECK_HANDOFF";

const reasonTexts: Record<string, string> = {
  [modelCallBudgetExceeded]: "本轮模型调用次数超出预算",
  [leaseExpired]: "执行进程失联，租约过期",
  [writeOutcomeUnknown]: "写入没有收到应答，结果不确定",
  [retriesExhausted]: "业务服务持续不可用，重试已用尽",
  [externalWaitExceeded]: "等待外部服务恢复超过最长等待时间",
  [recheckHandoff]: "恢复时复查发现业务条件已变化，无法干净停止",
  [inconclusive.code]: "核验无法判断写入是否生效",
  IDEMPOTENCY_KEY_PARAMETER_MISMATCH: "操作标识已被另一组参数的写入占用",
};

function withText(code: string): string {
  const text = reasonTexts[code];
  return text === undefined ? code : `${code}（${text}）`;
}

// The reason a write intent handed off gives for its task.
export function handoffReasonOf(intent: WriteIntent): string {
  if (intent.error === null) {
    throw new Error(`Write intent ${intent.operationId} was handed off without a reason`);
  }
  return intent.error.code;
}

// The failure a recovery follows: the previous holder's lease ran out, or the turn waited for the
// business service while it stayed unavailable through the retry policy.
export function recoveryTrigger(lease: Lease): string {
  return lease.recoveringFrom === "external_wait" ? retriesExhausted : leaseExpired;
}

// The business package's handoff hook, or the kernel's domain-neutral suggestion.
export type NextStepHook = (situation: HandoffSituation) => string;

export const checkWritesFirst: NextStepHook = () =>
  "先在业务系统中逐一核对上列写入意图是否已生效，再接着处理顾客的诉求";

// What a human taking over the task is given (交接信息), besides its summary.
export interface HandoffInfo extends HandoffSituation {
  // The failure that set the handoff off (LEASE_EXPIRED, WRITE_OUTCOME_UNKNOWN or
  // RETRIES_EXHAUSTED), kept where the reason is another, e.g. VERIFICATION_INCONCLUSIVE; null
  // when no failure did, e.g. for MODEL_CALL_BUDGET_EXCEEDED.
  trigger: string | null;
  // The customer's own words, in order, and the parameters they confirmed, if any.
  customerRequest: {
    messages: string[];
    confirmed: { tool: string; parameters: unknown } | null;
  };
  writeIntents: HandoffWriteIntent[];
  // The last thing the customer was told; null when nothing was.
  lastAgentMessage: string | null;
  // From the business package's handoff hook, never from the model.
  nextStep: string;
}

export interface Handoff {
  taskId: string;
  info: HandoffInfo;
  summary: string;
  createdAt: Date;
}

export interface HandoffContext {
  lease: Lease;
  suggestNextStep: NextStepHook;
}

// Hands the task over to a human with its handoff information and gives up the lease (inside a
// checkpoint). No executor takes it again and the model is not called for it any more.
export async function handOff(
  tx: ExecutionTx,
  { lease, suggestNextStep }: HandoffContext,
  reason: string,
  trigger: string | null,
  // The business's own account of the reason, if it gave one.
  detail?: ToolError,
): Promise<void> {
  const { taskId } = lease;
  // One after another: a transaction runs on one connection.
  const messages = await listUserVisibleMessages(tx, taskId);
  const confirmation = await customerConfirmation(tx, taskId);
  const writeIntents = (await listWriteIntents(tx, taskId)).map(handoffWriteIntent);
  const situation: HandoffSituation = {
    reason,
    ...(detail === undefined ? {} : { detail }),
    writeIntents,
  };
  const info: HandoffInfo = {
    ...situation,
    writeIntents,
    trigger,
    customerRequest: {
      messages: messages.filter((m) => m.role === "customer").map((m) => m.content),
      confirmed:
        confirmation === undefined
          ? null
          : { tool: confirmation.tool, parameters: confirmation.parameters },
    },
    lastAgentMessage: messages.findLast((m) => m.role === "agent")?.content ?? null,
    nextStep: nextStepOf(suggestNextStep, situation),
  };
  await tx.insert(handoffs).values({ taskId, info, summary: handoffSummary(info) });
  await releaseLeases(tx, [taskId], { state: "HANDED_OFF", handoffReason: reason });
}

// A hook that fails must not keep the task from a human: the handoff would not commit, and every
// later holder would fail the same way. The domain-neutral suggestion stands in.
function nextStepOf(hook: NextStepHook, situation: HandoffSituation): string {
  try {
    return hook(situation);
  } catch {
    return checkWritesFirst(situation);
  }
}

export async function getHandoff(
  db: ExecutionQueries,
  taskId: string,
): Promise<Handoff | undefined> {
  const [handoff] = await db.select().from(handoffs).where(eq(handoffs.taskId, taskId));
  return handoff;
}

function handoffWriteIntent(intent: WriteIntent): HandoffWriteIntent {
  const { tool, operation, operationId, state, parameters, result, error } = intent;
  return {
    tool,
    operation,
    operationId,
    state,
    parameters,
    result,
    error,
    verification:
      state === "VERIFIED_DONE"
        ? "done"
        : state === "VERIFIED_ABSENT"
          ? "absent"
          : state === "HANDOFF" && error?.code === inconclusive.code
            ? "inconclusive"
            : null,
    tookEffect: tookEffect(intent),
  };
}

function tookEffect({ state }: WriteIntent): boolean | null {
  switch (state) {
    case "CONFIRMED":
    case "VERIFIED_DONE":
      return true;
    // Never sent, turned away before being handled, refused, or verified absent past its
    // deadline: none of these can take effect any more.
    case "PREPARED":
    case "VERIFIED_ABSENT":
    case "REJECTED":
    case "CANCELLED":
      return false;
    // No answer, or no verification that could tell.
    case "SENT":
    case "UNKNOWN":
    case "HANDOFF":
      return null;
  }
}

const tookEffectTexts = { true: "已生效", false: "未生效", null: "无法确定是否生效" };
const verificationTexts = {
  done: "核验结论：已生效",
  absent: "核验结论：未生效",
  inconclusive: "核验结论：无法判断",
};

function handoffSummary(info: HandoffInfo): string {
  const { customerRequest, writeIntents } = info;
  const lines = [
    `转人工原因：${withText(info.reason)}`,
    ...(info.detail === undefined
      ? []
      : [`转人工说明：${info.detail.code}：${info.detail.message}`]),
    ...(info.trigger === null ? [] : [`故障触发：${withText(info.trigger)}`]),
    `顾客诉求：${customerRequest.messages.join(" / ") || "（顾客还没有说话）"}`,
  ];
  if (customerRequest.confirmed !== null) {
    const { tool, parameters } = customerRequest.confirmed;
    lines.push(`顾客已确认：${tool} ${canonicalJson(parameters)}`);
  }
  lines.push(writeIntents.length === 0 ? "写入意图：无，尚未向业务系统写入" : "写入意图：");
  for (const intent of writeIntents) {
    const facts = [
      intent.state,
      tookEffectTexts[`${intent.tookEffect}`],
      ...(intent.verification === null ? [] : [verificationTexts[intent.verification]]),
      ...(intent.tookEffect === true ? [`结果 ${canonicalJson(intent.result)}`] : []),
      ...(intent.error === null ? [] : [`${intent.error.code}：${intent.error.message}`]),
    ];
    lines.push(
      `- ${intent.tool}.${intent.operation}（操作标识 ${intent.operationId}）：${facts.join("，")}`,
    );
  }
  lines.push(`最后发给顾客的消息：${info.lastAgentMessage ?? "（无）"}`);
  lines.push(`下一步建议：${info.nextStep}`);
  return lines.join("\n");
}
