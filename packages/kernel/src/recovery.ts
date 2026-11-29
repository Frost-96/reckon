import { eq } from "drizzle-orm";
import type { WriteOperationDeclaration } from "./business-package.ts";
import { tasks } from "./db/schema.ts";
import { handOff } from "./handoff.ts";
import { checkpoint } from "./lease.ts";
import { recordLeaseEvent } from "./lease-events.ts";
import type { Arm } from "./runs.ts";
import type { ToolRegistry } from "./tool-registry.ts";
import { type VerificationContext, verifyWriteIntent } from "./verification.ts";
import { listWriteIntents, type WriteIntent } from "./write-intents.ts";

export interface RecoveryContext extends VerificationContext {
  tools: ToolRegistry;
  // no_verify leaves writes whose outcome is unknown to be sent again as they come up.
  arm: Arm;
}

// Runs after a takeover, once the turn's progress has been rebuilt from the step log. The
// spec's order is rebuild, verify writes whose outcome is unknown, recheck volatile reads;
// those two belong between the rebuilt and resumed events. Until resumed is checkpointed the
// task still needs recovery, so a holder dropped halfway leaves it to the next one.
export async function recover(context: RecoveryContext): Promise<"resumed" | "handed_off"> {
  const { db, lease } = context;
  const event = { taskId: lease.taskId, version: lease.version, owner: lease.owner };
  await checkpoint(db, lease, (tx) => recordLeaseEvent(tx, { ...event, kind: "rebuilt" }));
  const intents = context.arm === "no_verify" ? [] : await listWriteIntents(db, lease.taskId);
  for (const intent of intents) {
    if (intent.state !== "SENT" && intent.state !== "UNKNOWN") {
      continue;
    }
    const verified = await verifyWriteIntent(context, operationOf(context.tools, intent), intent);
    if (verified.state === "HANDOFF") {
      await checkpoint(db, lease, (tx) => handOff(tx, lease));
      return "handed_off";
    }
  }
  await checkpoint(db, lease, async (tx) => {
    await recordLeaseEvent(tx, { ...event, kind: "resumed" });
    await tx.update(tasks).set({ needsRecovery: false }).where(eq(tasks.id, lease.taskId));
  });
  return "resumed";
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
