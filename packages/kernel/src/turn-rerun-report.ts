import { type Confirmation, listConfirmations } from "./confirmations.ts";
import type { ExecutionQueries } from "./db/database.ts";
import { requestConfirmationName } from "./interaction.ts";
import { readStepLog, type Step, toolInputHash } from "./step-log.ts";
import { type InheritedRead, readTurnReruns, rerunDiscards } from "./turn-reruns.ts";

export const replanningKinds = ["no_confirmation", "kept", "deviated", "no_write"] as const;
export type Replanning = (typeof replanningKinds)[number];

export interface TurnRerun {
  taskId: string;
  turn: number;
  version: number;
  at: Date;
  discarded: { modelCalls: number; toolCalls: number };
  inheritedVolatileReads: InheritedRead[];
  confirmationSeq: number | null;
  replanning: Replanning;
}

export async function listTurnReruns(db: ExecutionQueries, taskId: string): Promise<TurnRerun[]> {
  const [reruns, steps, confirmations] = await Promise.all([
    readTurnReruns(db, taskId),
    readStepLog(db, taskId),
    listConfirmations(db, taskId),
  ]);
  return reruns.map((rerun) => {
    const sameTurn = reruns.filter((other) => other.turn === rerun.turn);
    const earlier = sameTurn.filter((other) => other.version < rerun.version);
    const next = sameTurn.find((other) => other.version > rerun.version);
    const discarded = steps.filter(
      (step) => rerunDiscards(rerun, step) && !earlier.some((other) => rerunDiscards(other, step)),
    );
    const own = steps.filter(
      (step) =>
        step.turn === rerun.turn &&
        step.attempt >= rerun.version &&
        (next === undefined || rerunDiscards(next, step)),
    );
    const confirmation = confirmations.find((c) => c.seq === rerun.confirmationSeq);
    return {
      taskId,
      turn: rerun.turn,
      version: rerun.version,
      at: rerun.at,
      discarded: {
        modelCalls: discarded.filter((step) => step.kind === "model").length,
        toolCalls: discarded.filter((step) => step.kind === "tool").length,
      },
      inheritedVolatileReads: rerun.inheritedVolatileReads,
      confirmationSeq: rerun.confirmationSeq,
      replanning:
        confirmation === undefined
          ? "no_confirmation"
          : replanning(own, confirmation, confirmations),
    };
  });
}

function replanning(
  own: readonly Step[],
  confirmation: Confirmation,
  confirmations: readonly Confirmation[],
): Replanning {
  for (const step of own) {
    if (step.kind !== "tool") {
      continue;
    }
    if (step.input.name === confirmation.tool) {
      const confirmed = toolInputHash(confirmation.tool, confirmation.parameters);
      return step.inputHash === confirmed ? "kept" : "deviated";
    }
    const requested = confirmations.find((c) => c.seq === step.seq);
    if (step.input.name === requestConfirmationName && requested?.tool === confirmation.tool) {
      return requested.parametersHash === confirmation.parametersHash ? "kept" : "deviated";
    }
  }
  return "no_write";
}
