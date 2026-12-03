import { eq } from "drizzle-orm";
import type { WriteOperationDeclaration } from "./business-package.ts";
import { customerConfirmation } from "./confirmations.ts";
import { tasks } from "./db/schema.ts";
import {
  type HandoffContext,
  handOff,
  handoffReasonOf,
  leaseExpired,
  recoveryTrigger,
} from "./handoff.ts";
import { checkpoint } from "./lease.ts";
import { recordLeaseEvent } from "./lease-events.ts";
import { type RecheckContext, recheck, rechecksOnRecovery } from "./recheck.ts";
import type { Arm } from "./runs.ts";
import type { NewStep } from "./step-log.ts";
import type { ToolRegistry } from "./tool-registry.ts";
import { type InheritedRead, keptSteps, recordTurnRerun } from "./turn-reruns.ts";
import { type VerificationContext, verifyWriteIntent } from "./verification.ts";
import { listWriteIntents, type WriteIntent } from "./write-intents.ts";

export interface RecoveryContext extends VerificationContext, HandoffContext, RecheckContext {
  tools: ToolRegistry;
  arm: Arm;
}

export type Recovery = { handedOff: false; steps: NewStep[] } | { handedOff: true };

export async function recover(
  context: RecoveryContext,
  steps: readonly NewStep[],
): Promise<Recovery> {
  const { db, lease } = context;
  const event = { taskId: lease.taskId, version: lease.version, owner: lease.owner };
  const rerun =
    context.arm === "turn_rerun"
      ? {
          taskId: lease.taskId,
          version: lease.version,
          turn: lease.turn,
          inheritedVolatileReads: volatileReadsBefore(context, steps),
        }
      : undefined;
  await checkpoint(db, lease, async (tx) => {
    await recordLeaseEvent(tx, { ...event, kind: "rebuilt" });
    if (rerun !== undefined) {
      const confirmation = await customerConfirmation(tx, lease.taskId);
      await recordTurnRerun(tx, { ...rerun, confirmationSeq: confirmation?.seq ?? null });
    }
  });
  const intents = context.arm === "no_verify" ? [] : await listWriteIntents(db, lease.taskId);
  for (const intent of intents) {
    if (intent.state !== "SENT" && intent.state !== "UNKNOWN") {
      continue;
    }
    const verified = await verifyWriteIntent(context, operationOf(context.tools, intent), intent);
    if (verified.state === "HANDOFF") {
      const reason = handoffReasonOf(verified);
      await checkpoint(db, lease, (tx) => handOff(tx, context, reason, recoveryTrigger(lease)));
      return { handedOff: true };
    }
  }
  if (context.arm === "handoff_on_failure") {
    await checkpoint(db, lease, (tx) => handOff(tx, context, leaseExpired, leaseExpired));
    return { handedOff: true };
  }
  if (rechecksOnRecovery(context.arm) && (await recheck(context, steps)).handedOff) {
    return { handedOff: true };
  }
  await checkpoint(db, lease, async (tx) => {
    await recordLeaseEvent(tx, { ...event, kind: "resumed" });
    await tx.update(tasks).set({ needsRecovery: false }).where(eq(tasks.id, lease.taskId));
  });
  return { handedOff: false, steps: rerun === undefined ? [...steps] : keptSteps(steps, [rerun]) };
}

function operationOf(tools: ToolRegistry, intent: WriteIntent): WriteOperationDeclaration {
  const tool = tools.find(intent.tool);
  const operation =
    tool?.kind === "write"
      ? tool.operations.find((candidate) => candidate.name === intent.operation)
      : undefined;
  if (operation === undefined) {
    throw new Error(`No write operation ${intent.tool}.${intent.operation} to verify`);
  }
  return operation;
}

function volatileReadsBefore(
  { lease, tools }: RecoveryContext,
  steps: readonly NewStep[],
): InheritedRead[] {
  const latest = new Map<string, InheritedRead>();
  for (const step of steps) {
    if (step.turn >= lease.turn || step.kind !== "tool" || step.status !== "ok") {
      continue;
    }
    const tool = tools.find(step.input.name);
    if (tool?.kind === "read" && tool.volatility === "volatile") {
      latest.delete(step.inputHash);
      latest.set(step.inputHash, { seq: step.seq, tool: tool.name });
    }
  }
  return [...latest.values()].sort((a, b) => a.seq - b.seq);
}
