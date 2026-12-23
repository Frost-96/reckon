import { eq } from "drizzle-orm";
import type { ToolError, WriteOperationDeclaration } from "./business-package.ts";
import { customerConfirmation } from "./confirmations.ts";
import { tasks } from "./db/schema.ts";
import {
  type HandoffContext,
  handOff,
  handoffReasonOf,
  leaseExpired,
  recoveryTrigger,
  retriesExhausted,
  writeOutcomeUnknown,
} from "./handoff.ts";
import { checkpoint } from "./lease.ts";
import { recordLeaseEvent } from "./lease-events.ts";
import { type RecheckContext, recheck } from "./recheck.ts";
import type { ServiceUnavailableError } from "./retry.ts";
import type { Arm } from "./runs.ts";
import type { NewStep } from "./step-log.ts";
import type { ToolRegistry } from "./tool-registry.ts";
import { type InheritedRead, keptSteps, recordTurnRerun } from "./turn-reruns.ts";
import {
  type VerificationContext,
  verifyWriteIntent,
  type WhenUnanswered,
} from "./verification.ts";
import { hasUnknownOutcome, listWriteIntents, type WriteIntent } from "./write-intents.ts";

export interface ArmBehaviour {
  verifiesUnknownOutcomes: boolean;
  recover(context: RecoveryContext, steps: readonly NewStep[]): Promise<Recovery>;
  settleUnknownOutcome(
    context: VerificationContext,
    operation: WriteOperationDeclaration,
    intent: WriteIntent,
    resend: () => Promise<WriteIntent>,
  ): Promise<SettledWrite>;
  retriesRanOut(error: ServiceUnavailableError): RetriesRanOut;
}

export interface RecoveryContext extends VerificationContext, HandoffContext, RecheckContext {
  tools: ToolRegistry;
}

export type Recovery = { handedOff: false; steps: NewStep[] } | { handedOff: true };

export type SettledWrite = { intent: WriteIntent } | { handOff: ToolError };

export type RetriesRanOut = { kind: "wait_external" } | { kind: "hand_off"; error: ToolError };

interface Traits {
  interruptedTurn: "kept" | "rerun";
  unknownOutcome: "verify" | "resend";
  afterFault: "continue" | "hand_off";
  rechecks: boolean;
}

const traitsOf: Record<Arm, Traits> = {
  turn_rerun: {
    interruptedTurn: "rerun",
    unknownOutcome: "verify",
    afterFault: "continue",
    rechecks: false,
  },
  call_checkpoint: {
    interruptedTurn: "kept",
    unknownOutcome: "verify",
    afterFault: "continue",
    rechecks: true,
  },
  handoff_on_failure: {
    interruptedTurn: "kept",
    unknownOutcome: "verify",
    afterFault: "hand_off",
    rechecks: false,
  },
  no_verify: {
    interruptedTurn: "kept",
    unknownOutcome: "resend",
    afterFault: "continue",
    rechecks: true,
  },
  no_recheck: {
    interruptedTurn: "kept",
    unknownOutcome: "verify",
    afterFault: "continue",
    rechecks: false,
  },
};

export function behaviourOf(arm: Arm): ArmBehaviour {
  const traits = traitsOf[arm];
  return {
    verifiesUnknownOutcomes: traits.unknownOutcome === "verify",
    recover: (context, steps) => recover(traits, context, steps),
    settleUnknownOutcome: (context, operation, intent, resend) =>
      settleUnknownOutcome(traits, context, operation, intent, resend),
    retriesRanOut: (error) => retriesRanOut(traits, error),
  };
}

function whenUnanswered(traits: Traits): WhenUnanswered {
  return traits.afterFault === "continue" ? "wait_external" : "hand_off";
}

const outcomeWasUnknown: ToolError = {
  code: writeOutcomeUnknown,
  message: "这个写操作没有收到应答，已核验并转人工",
};

async function settleUnknownOutcome(
  traits: Traits,
  context: VerificationContext,
  operation: WriteOperationDeclaration,
  intent: WriteIntent,
  resend: () => Promise<WriteIntent>,
): Promise<SettledWrite> {
  if (traits.unknownOutcome === "resend") {
    return { intent: await resend() };
  }
  const verified = await verifyWriteIntent(context, operation, intent, whenUnanswered(traits));
  if (traits.afterFault === "hand_off" && verified.state !== "HANDOFF") {
    return { handOff: outcomeWasUnknown };
  }
  return { intent: verified };
}

function retriesRanOut(traits: Traits, error: ServiceUnavailableError): RetriesRanOut {
  if (traits.afterFault === "continue") {
    return { kind: "wait_external" };
  }
  const message = `业务服务持续不可用：${error.target} 尝试 ${error.attempts} 次均未成功，已转人工`;
  return { kind: "hand_off", error: { code: retriesExhausted, message } };
}

async function recover(
  traits: Traits,
  context: RecoveryContext,
  steps: readonly NewStep[],
): Promise<Recovery> {
  const { db, lease } = context;
  const event = { taskId: lease.taskId, version: lease.version, owner: lease.owner };
  const rerun =
    traits.interruptedTurn === "rerun"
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
  const intents =
    traits.unknownOutcome === "resend" ? [] : await listWriteIntents(db, lease.taskId);
  for (const intent of intents) {
    if (!hasUnknownOutcome(intent)) {
      continue;
    }
    const verified = await verifyWriteIntent(
      context,
      operationOf(context.tools, intent),
      intent,
      whenUnanswered(traits),
    );
    if (verified.state === "HANDOFF") {
      const reason = handoffReasonOf(verified);
      await checkpoint(db, lease, (tx) => handOff(tx, context, reason, recoveryTrigger(lease)));
      return { handedOff: true };
    }
  }
  if (traits.afterFault === "hand_off") {
    await checkpoint(db, lease, (tx) => handOff(tx, context, leaseExpired, leaseExpired));
    return { handedOff: true };
  }
  if (traits.rechecks && (await recheck(context, steps)).handedOff) {
    return { handedOff: true };
  }
  await checkpoint(db, lease, async (tx) => {
    await recordLeaseEvent(tx, { ...event, kind: "resumed" });
    await tx.update(tasks).set({ needsRecovery: false }).where(eq(tasks.id, lease.taskId));
  });
  return { handedOff: false, steps: rerun === undefined ? [...steps] : keptSteps(steps, [rerun]) };
}

export function operationOf(tools: ToolRegistry, intent: WriteIntent): WriteOperationDeclaration {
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
