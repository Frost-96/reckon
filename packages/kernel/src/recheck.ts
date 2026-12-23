import { canonicalHash, canonicalJson } from "@reckon/shared";
import { and, asc, eq, ne } from "drizzle-orm";
import type {
  AssessInput,
  ConfirmationSubject,
  Disposition,
  DispositionKind,
  ReadChange,
  ReadToolDeclaration,
} from "./business-package.ts";
import {
  type Confirmation,
  customerConfirmation,
  invalidateConfirmations,
  unansweredConfirmation,
} from "./confirmations.ts";
import type { ExecutionDb, ExecutionQueries, ExecutionTx } from "./db/database.ts";
import { rechecks } from "./db/schema.ts";
import { type HandoffContext, handOff, recheckHandoff, recoveryTrigger } from "./handoff.ts";
import { checkpoint } from "./lease.ts";
import type { ModelMessage } from "./model.ts";
import { unexecutedConfirmation } from "./pending-tool-calls.ts";
import { type ReadContext, runReadTool } from "./read-tool.ts";
import type { NewStep, ToolStep } from "./step-log.ts";
import { asStoredJson } from "./stored-json.ts";
import { recordTimelineEvent } from "./timeline.ts";
import type { ToolRegistry } from "./tool-registry.ts";
import { writeIntentView } from "./write-intent-view.ts";
import {
  listWriteIntents,
  transitionWriteIntent,
  type UnknownOutcomeState,
  type WriteIntentState,
} from "./write-intents.ts";

export type Assess = (input: AssessInput) => Disposition;

export interface RecheckContext extends ReadContext, HandoffContext {
  db: ExecutionDb;
  tools: ToolRegistry;
  assess: Assess | undefined;
}

export interface RecheckedRead {
  seq: number;
  tool: string;
  changed: boolean;
}

export type Recheck = typeof rechecks.$inferSelect;

export async function recheck(
  context: RecheckContext,
  steps: readonly NewStep[],
): Promise<{ handedOff: boolean }> {
  const { db, lease } = context;
  const reads: RecheckedRead[] = [];
  const changes: ReadChange[] = [];
  for (const { step, tool, parameters } of volatileReads(context.tools, steps)) {
    const outcome = await runReadTool(context, tool, parameters);
    const after = asStoredJson(outcome.ok ? outcome.value : { error: outcome.error });
    const changed = canonicalHash(after) !== canonicalHash(step.output);
    reads.push({ seq: step.seq, tool: tool.name, changed });
    if (changed) {
      changes.push({ tool: tool.name, parameters, before: step.output, after });
    }
  }
  const disposition: Disposition =
    changes.length === 0 || context.assess === undefined
      ? { kind: "continue" }
      : context.assess(await assessInput(context, steps, changes));
  const record = {
    version: lease.version,
    turn: lease.turn,
    afterSeq: steps.at(-1)?.seq ?? 0,
    reads,
    changes,
    disposition: disposition.kind,
    reason: disposition.kind === "continue" ? null : disposition.reason,
  };
  await checkpoint(db, lease, async (tx) => {
    await tx.insert(rechecks).values({ taskId: lease.taskId, ...record });
    await recordTimelineEvent(tx, lease.taskId, { kind: "recheck", ...record });
    await enforce(tx, context, disposition);
  });
  return { handedOff: disposition.kind === "handoff" };
}

interface VolatileRead {
  step: ToolStep;
  tool: ReadToolDeclaration;
  parameters: unknown;
}

function volatileReads(tools: ToolRegistry, steps: readonly NewStep[]): VolatileRead[] {
  const latest = new Map<string, VolatileRead>();
  for (const step of steps) {
    if (step.kind !== "tool" || step.status !== "ok") {
      continue;
    }
    const tool = tools.find(step.input.name);
    if (tool?.kind === "read" && tool.volatility === "volatile") {
      const parameters = tool.parameters.parse(JSON.parse(step.input.arguments));
      latest.delete(step.inputHash);
      latest.set(step.inputHash, { step, tool, parameters });
    }
  }
  return [...latest.values()];
}

async function assessInput(
  { db, lease, tools }: RecheckContext,
  steps: readonly NewStep[],
  changes: readonly ReadChange[],
): Promise<AssessInput> {
  const [intents, confirmation, unanswered] = await Promise.all([
    listWriteIntents(db, lease.taskId),
    customerConfirmation(db, lease.taskId),
    unansweredConfirmation(db, lease.taskId),
  ]);
  return {
    customerId: lease.customerId,
    changes,
    writeIntents: intents.map(writeIntentView),
    confirmation: toolAndParameters(confirmation),
    unansweredConfirmation: toolAndParameters(unanswered),
    unexecutedConfirmation: unexecutedConfirmation(tools, steps, lease.turn),
  };
}

function toolAndParameters(
  confirmation: Confirmation | undefined,
): ConfirmationSubject | undefined {
  return confirmation === undefined
    ? undefined
    : { tool: confirmation.tool, parameters: confirmation.parameters };
}

function cancellable(
  state: WriteIntentState,
): state is "PREPARED" | "VERIFIED_ABSENT" | UnknownOutcomeState {
  return (
    state === "PREPARED" || state === "VERIFIED_ABSENT" || state === "SENT" || state === "UNKNOWN"
  );
}

async function enforce(
  tx: ExecutionTx,
  context: RecheckContext,
  disposition: Disposition,
): Promise<void> {
  const { lease } = context;
  switch (disposition.kind) {
    case "continue":
      return;
    case "handoff":
      await handOff(tx, context, recheckHandoff, recoveryTrigger(lease), {
        detail: disposition.reason,
      });
      return;
    case "stop":
      for (const intent of await listWriteIntents(tx, lease.taskId)) {
        if (cancellable(intent.state)) {
          await transitionWriteIntent(tx, intent, {
            from: intent.state,
            to: "CANCELLED",
          });
        }
      }
      await invalidateConfirmations(tx, lease.taskId);
      return;
    case "reconfirm":
      await invalidateConfirmations(tx, lease.taskId);
  }
}

export async function listRechecks(db: ExecutionQueries, taskId: string): Promise<Recheck[]> {
  return db
    .select()
    .from(rechecks)
    .where(eq(rechecks.taskId, taskId))
    .orderBy(asc(rechecks.version));
}

export interface RecheckNotice {
  turn: number;
  afterSeq: number;
  message: ModelMessage;
}

const instructions: Record<Exclude<DispositionKind, "continue">, string> = {
  reconfirm:
    "顾客此前的确认和尚未答复的确认请求（如有）已作废：按变化后的条件重新请顾客确认，确认前不能提交写入。",
  stop: "尚未生效的写入已作废，不会再提交：向顾客说明原因，不要再提交。",
  handoff: "任务已转人工。",
};

export async function listRecheckNotices(
  db: ExecutionQueries,
  taskId: string,
): Promise<RecheckNotice[]> {
  const rows = await db
    .select()
    .from(rechecks)
    .where(and(eq(rechecks.taskId, taskId), ne(rechecks.disposition, "continue")))
    .orderBy(asc(rechecks.version));
  return rows.flatMap(({ turn, afterSeq, disposition, reason, changes }) => {
    if (disposition === "continue" || reason === null) {
      return [];
    }
    const recheck = { disposition, reason, instruction: instructions[disposition], changes };
    return [{ turn, afterSeq, message: { role: "system", content: canonicalJson({ recheck }) } }];
  });
}
