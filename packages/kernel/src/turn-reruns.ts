import { asc, eq } from "drizzle-orm";
import { type Confirmation, listConfirmations } from "./confirmations.ts";
import type { ExecutionQueries } from "./db/database.ts";
import { turnReruns } from "./db/schema.ts";
import { requestConfirmationName } from "./interaction.ts";
import { type NewStep, readStepLog, type Step, toolInputHash } from "./step-log.ts";

// A volatile read of an earlier turn that a rerun kept in its context as it was.
export interface InheritedRead {
  seq: number;
  tool: string;
}

interface TurnRerunRecord {
  taskId: string;
  // The lease that reran the turn: the turn's steps of earlier attempts are discarded.
  version: number;
  turn: number;
  confirmationSeq: number | null;
  inheritedVolatileReads: InheritedRead[];
}

// What a rerun did with the write the customer had confirmed when it began: the replanning
// deviation is the share of "deviated" among the reruns that replanned it ("kept" + "deviated").
export type Replanning =
  // There was no confirmation to keep.
  | "no_confirmation"
  // It called the confirmed write tool, or asked to confirm it, with the confirmed parameters.
  | "kept"
  // It did so with other parameters (the kernel then refuses the write until they are confirmed).
  | "deviated"
  // It did neither before the turn ended or the next rerun began.
  | "no_write";

// What a rerun did, from its record, the step log and the confirmations.
export interface TurnRerun {
  taskId: string;
  turn: number;
  version: number;
  // By the database clock, when the rerun began.
  at: Date;
  // Steps of the interrupted attempts this rerun threw away: the calls it makes over again.
  discarded: { modelCalls: number; toolCalls: number };
  // Volatile reads of earlier turns the rerun kept in its context without running them again.
  // This arm rechecks nothing, so when one went stale only the business service's checks at
  // write time can catch it.
  inheritedVolatileReads: InheritedRead[];
  // Seq of the confirmation the customer had given when the rerun began, if any.
  confirmationSeq: number | null;
  replanning: Replanning;
}

export async function recordTurnRerun(db: ExecutionQueries, rerun: TurnRerunRecord): Promise<void> {
  await db.insert(turnReruns).values(rerun);
}

export async function readTurnReruns(
  db: ExecutionQueries,
  taskId: string,
): Promise<(TurnRerunRecord & { at: Date })[]> {
  const rows = await db
    .select()
    .from(turnReruns)
    .where(eq(turnReruns.taskId, taskId))
    .orderBy(asc(turnReruns.version));
  return rows.map((row) => ({
    ...row,
    inheritedVolatileReads: row.inheritedVolatileReads as InheritedRead[],
  }));
}

type RerunBounds = Pick<TurnRerunRecord, "turn" | "version">;

// A rerun discards the steps its turn had logged under earlier leases.
function discards(rerun: RerunBounds, step: NewStep): boolean {
  return step.turn === rerun.turn && step.attempt < rerun.version;
}

// The steps the model's context is built from: every step no rerun has discarded.
export function keptSteps<S extends NewStep>(
  steps: readonly S[],
  reruns: readonly RerunBounds[],
): S[] {
  return steps.filter((step) => !reruns.some((rerun) => discards(rerun, step)));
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
    // Steps an earlier rerun of the same turn already discarded are not counted again.
    const discarded = steps.filter(
      (step) => discards(rerun, step) && !earlier.some((other) => discards(other, step)),
    );
    // What this rerun did, up to the next rerun of the turn, if one came.
    const own = steps.filter(
      (step) =>
        step.turn === rerun.turn &&
        step.attempt >= rerun.version &&
        (next === undefined || discards(next, step)),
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

// Judged by the rerun's first step that acts on the confirmed write tool.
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
    // A confirmation request that went through left a confirmation under its step's seq.
    const requested = confirmations.find((c) => c.seq === step.seq);
    if (step.input.name === requestConfirmationName && requested?.tool === confirmation.tool) {
      return requested.parametersHash === confirmation.parametersHash ? "kept" : "deviated";
    }
  }
  return "no_write";
}
