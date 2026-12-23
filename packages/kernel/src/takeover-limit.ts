import { operationOf } from "./arm.ts";
import { type HandoffContext, handOff, leaseExpired, takeoverLimitExceeded } from "./handoff.ts";
import { checkpoint, type Lease } from "./lease.ts";
import type { ToolRegistry } from "./tool-registry.ts";
import { type VerificationContext, verifyWriteIntent } from "./verification.ts";
import { hasUnknownOutcome, listWriteIntents } from "./write-intents.ts";

export const maxTakeoversPerTurn = 8;

export function isOverTakeoverLimit(lease: Lease): boolean {
  return lease.turnExpiries > maxTakeoversPerTurn;
}

export interface TakeoverLimitContext extends HandoffContext {
  db: VerificationContext["db"];
  onError: (error: unknown) => void;
}

export async function handOffOverTakeoverLimit(
  context: TakeoverLimitContext,
  verifyWrites: () => Promise<void>,
): Promise<"handed_off"> {
  const { db, lease, onError } = context;
  const nobodyTriedToHandOffYet = lease.turnExpiries === maxTakeoversPerTurn + 1;
  if (nobodyTriedToHandOffYet) {
    await verifyWrites().catch(onError);
  }
  await checkpoint(db, lease, (tx) => handOff(tx, context, takeoverLimitExceeded, leaseExpired));
  return "handed_off";
}

export interface LastVerificationContext extends VerificationContext {
  tools: ToolRegistry;
}

export async function verifyUnknownOutcomesOnce(context: LastVerificationContext): Promise<void> {
  const { db, lease, tools } = context;
  for (const intent of await listWriteIntents(db, lease.taskId)) {
    if (hasUnknownOutcome(intent)) {
      await verifyWriteIntent(context, operationOf(tools, intent), intent, "hand_off");
    }
  }
}
