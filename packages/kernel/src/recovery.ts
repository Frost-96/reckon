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
  // turn_rerun starts the interrupted turn over; no_verify leaves writes whose outcome is unknown
  // to be sent again as they come up; handoff_on_failure hands the task off once it is verified;
  // no_recheck goes on with the old read results.
  arm: Arm;
}

export type Recovery =
  // Recovered: the turn goes on from these steps.
  | { handedOff: false; steps: NewStep[] }
  // A human takes over: verification could not tell whether a write took effect, or the arm
  // hands off after any failure.
  | { handedOff: true };

// Runs after a takeover or a wait for the business service, once the turn's progress has been
// rebuilt from the step log. The spec's order is rebuild, verify writes whose outcome is unknown,
// recheck volatile reads; those two belong between the rebuilt and resumed events. Until resumed is checkpointed the
// task still needs recovery, so a holder dropped halfway leaves it to the next one.
//
// Under turn_rerun (arm A) the rebuild keeps only what outlives a turn: the conversation so far,
// the customer's confirmations and the write intents. The interrupted turn starts over, so its
// model calls and reads are made again. Reads of earlier turns are not: this arm has no recheck,
// so when they went stale only the business service's own checks at write time catch it. Its
// writes are verified like every other arm's before the turn starts over.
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
      // What a replanned write should keep: the parameters the customer confirmed.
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
  // handoff_on_failure (arm C) does not go on after its executor failed: with the writes
  // verified, the task goes to a human. Nothing after verification (no recheck) applies to it.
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

// The successful volatile reads of the turns before the lease's, deduplicated by tool and
// parameters as a recheck would, each by its latest step.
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
