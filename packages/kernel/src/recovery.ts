import { eq } from "drizzle-orm";
import { customerConfirmation } from "./confirmations.ts";
import type { ExecutionDb } from "./db/database.ts";
import { tasks } from "./db/schema.ts";
import { checkpoint, type Lease } from "./lease.ts";
import { recordLeaseEvent } from "./lease-events.ts";
import { armOfRun } from "./runs.ts";
import type { NewStep } from "./step-log.ts";
import type { ToolRegistry } from "./tool-registry.ts";
import { type InheritedRead, keptSteps, recordTurnRerun } from "./turn-reruns.ts";

export interface RecoveryContext {
  db: ExecutionDb;
  lease: Lease;
  tools: ToolRegistry;
}

// Runs after a takeover, once the turn's progress has been rebuilt from the step log, and returns
// the steps the turn goes on from. The spec's order is rebuild, verify writes whose outcome is
// unknown, recheck volatile reads; those two belong between the rebuilt and resumed events. Until
// resumed is checkpointed the task still needs recovery, so a holder dropped halfway leaves it to
// the next one.
//
// Under turn_rerun (arm A) the rebuild keeps only what outlives a turn: the conversation so far,
// the customer's confirmations and the write intents. The interrupted turn starts over, so its
// model calls and reads are made again. Reads of earlier turns are not: this arm has no recheck,
// so when they went stale only the business service's own checks at write time catch it.
export async function recover(
  context: RecoveryContext,
  steps: readonly NewStep[],
): Promise<NewStep[]> {
  const { db, lease } = context;
  const event = { taskId: lease.taskId, version: lease.version, owner: lease.owner };
  const rerun =
    (await armOfRun(db, lease.runId)) === "turn_rerun"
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
  await checkpoint(db, lease, async (tx) => {
    await recordLeaseEvent(tx, { ...event, kind: "resumed" });
    await tx.update(tasks).set({ needsRecovery: false }).where(eq(tasks.id, lease.taskId));
  });
  return rerun === undefined ? [...steps] : keptSteps(steps, [rerun]);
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
