import { canonicalHash, canonicalJson } from "@reckon/shared";
import { and, asc, eq, ne } from "drizzle-orm";
import type {
  AssessInput,
  Disposition,
  DispositionKind,
  ReadChange,
  ReadToolDeclaration,
} from "./business-package.ts";
import { customerConfirmation, invalidateConfirmations } from "./confirmations.ts";
import type { ExecutionDb, ExecutionQueries, ExecutionTx } from "./db/database.ts";
import { rechecks } from "./db/schema.ts";
import { type HandoffContext, handOff, leaseExpired, recheckHandoff } from "./handoff.ts";
import { checkpoint, type Lease } from "./lease.ts";
import type { ModelMessage } from "./model.ts";
import { type ReadContext, runReadTool } from "./read-tool.ts";
import type { Arm } from "./runs.ts";
import type { NewStep, ToolStep } from "./step-log.ts";
import { asStoredJson } from "./stored-json.ts";
import type { ToolRegistry } from "./tool-registry.ts";
import { listWriteIntents, transitionWriteIntent, type WriteIntentState } from "./write-intents.ts";

// Recheck (复查, ADR 0004): after verification, a recovering holder runs the task's volatile reads
// again exactly as they were made, deduplicated by tool and parameters, and compares the results'
// hashes. When none changed, the model's context stays as it was, so the next model request is
// the one a run without the fault would have made. When some did, the business package's assess
// hook decides the disposition (处置) and the kernel enforces it here, so the model cannot get
// around it.

export type Assess = (input: AssessInput) => Disposition;

export interface RecheckContext extends ReadContext, HandoffContext {
  db: ExecutionDb;
  tools: ToolRegistry;
  // The business package's hook; every change counts as continue without one.
  assess: Assess | undefined;
}

// A volatile read the recheck ran again: the step whose result it compared with.
export interface RecheckedRead {
  seq: number;
  tool: string;
  changed: boolean;
}

export type Recheck = typeof rechecks.$inferSelect;

// Whether the arm's recovery rechecks: call_checkpoint (B) and its no_verify ablation do.
// turn_rerun reruns the interrupted turn's reads anyway and leaves earlier turns' to the business
// service's own checks (ADR 0007); handoff_on_failure hands the task off right after
// verification; no_recheck is the ablation that goes on with the old read results.
export function rechecksOnRecovery(arm: Arm): boolean {
  return arm === "call_checkpoint" || arm === "no_verify";
}

// Runs between verification and resuming. `steps` is the context the turn goes on from. Either
// the task goes on (handedOff false) under the enforced disposition, or a human has it.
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
      : context.assess(await assessInput(db, lease, changes));
  await checkpoint(db, lease, async (tx) => {
    await tx.insert(rechecks).values({
      taskId: lease.taskId,
      version: lease.version,
      turn: lease.turn,
      afterSeq: steps.at(-1)?.seq ?? 0,
      reads,
      changes,
      disposition: disposition.kind,
      reason: disposition.kind === "continue" ? null : disposition.reason,
    });
    await enforce(tx, context, disposition);
  });
  return { handedOff: disposition.kind === "handoff" };
}

interface VolatileRead {
  step: ToolStep;
  tool: ReadToolDeclaration;
  parameters: unknown;
}

// The context's successful volatile reads, each tool and parameters once, by its latest step.
function volatileReads(tools: ToolRegistry, steps: readonly NewStep[]): VolatileRead[] {
  const latest = new Map<string, VolatileRead>();
  for (const step of steps) {
    if (step.kind !== "tool" || step.status !== "ok") {
      continue;
    }
    const tool = tools.find(step.input.name);
    if (tool?.kind === "read" && tool.volatility === "volatile") {
      // It parsed when it ran, so it parses the same way now.
      const parameters = tool.parameters.parse(JSON.parse(step.input.arguments));
      latest.delete(step.inputHash);
      latest.set(step.inputHash, { step, tool, parameters });
    }
  }
  return [...latest.values()];
}

async function assessInput(
  db: ExecutionDb,
  lease: Lease,
  changes: readonly ReadChange[],
): Promise<AssessInput> {
  const [intents, confirmation] = await Promise.all([
    listWriteIntents(db, lease.taskId),
    customerConfirmation(db, lease.taskId),
  ]);
  return {
    customerId: lease.customerId,
    changes,
    writeIntents: intents.map(({ operationId, tool, operation, state, parameters }) => ({
      operationId,
      tool,
      operation,
      state,
      parameters,
    })),
    confirmation:
      confirmation === undefined
        ? undefined
        : { tool: confirmation.tool, parameters: confirmation.parameters },
  };
}

// What disposition stop cancels: every write not known to be in effect or settled otherwise.
function cancellable(
  state: WriteIntentState,
): state is "PREPARED" | "VERIFIED_ABSENT" | "SENT" | "UNKNOWN" {
  return (
    state === "PREPARED" || state === "VERIFIED_ABSENT" || state === "SENT" || state === "UNKNOWN"
  );
}

// Inside the checkpoint that records the recheck.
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
      // Recheck runs only after a takeover so far: the lease running out set it off.
      await handOff(tx, context, recheckHandoff, leaseExpired, disposition.reason);
      return;
    case "stop":
      // Writes not known to be in effect are never sent (again); one in effect would have made it
      // a handoff. SENT and UNKNOWN are left unverified only by no_verify.
      for (const intent of await listWriteIntents(tx, lease.taskId)) {
        if (cancellable(intent.state)) {
          await transitionWriteIntent(tx, intent.operationId, {
            from: intent.state,
            to: "CANCELLED",
          });
        }
      }
      await invalidateConfirmations(tx, lease.taskId);
      return;
    case "reconfirm":
      // A write intent not yet in effect takes the newly confirmed parameters when it goes out,
      // under its original operation ID (write-tool.ts).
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

// What the model is told about a disposition other than continue, placed in the turn's context
// after the step logged last before the recheck (and after the results of that model step's
// calls, which always follow it).
export interface RecheckNotice {
  turn: number;
  afterSeq: number;
  message: ModelMessage;
}

const instructions: Record<Exclude<DispositionKind, "continue">, string> = {
  reconfirm: "顾客此前的确认已作废：按变化后的条件重新请顾客确认，确认前不能提交写入。",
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
