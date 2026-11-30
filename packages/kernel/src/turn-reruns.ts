import { asc, eq } from "drizzle-orm";
import type { ExecutionQueries } from "./db/database.ts";
import { turnReruns } from "./db/schema.ts";
import type { NewStep } from "./step-log.ts";

// How the turn_rerun arm starts an interrupted turn over: each rerun is recorded, and the steps
// it discards stay in the log but leave the model's context. What a rerun cost and whether it
// replanned the confirmed write is measured apart, in turn-rerun-report.ts.

// A volatile read of an earlier turn that a rerun kept in its context as it was.
export interface InheritedRead {
  seq: number;
  tool: string;
}

export interface TurnRerunRecord {
  taskId: string;
  // The lease that reran the turn: the turn's steps of earlier attempts are discarded.
  version: number;
  turn: number;
  confirmationSeq: number | null;
  inheritedVolatileReads: InheritedRead[];
}

export async function recordTurnRerun(db: ExecutionQueries, rerun: TurnRerunRecord): Promise<void> {
  await db.insert(turnReruns).values(rerun);
}

export async function readTurnReruns(
  db: ExecutionQueries,
  taskId: string,
): Promise<(TurnRerunRecord & { at: Date })[]> {
  return db
    .select()
    .from(turnReruns)
    .where(eq(turnReruns.taskId, taskId))
    .orderBy(asc(turnReruns.version));
}

type RerunBounds = Pick<TurnRerunRecord, "turn" | "version">;

// A rerun discards the steps its turn had logged under earlier leases.
export function rerunDiscards(rerun: RerunBounds, step: NewStep): boolean {
  return step.turn === rerun.turn && step.attempt < rerun.version;
}

// The steps the model's context is built from: every step no rerun has discarded.
export function keptSteps<S extends NewStep>(
  steps: readonly S[],
  reruns: readonly RerunBounds[],
): S[] {
  return steps.filter((step) => !reruns.some((rerun) => rerunDiscards(rerun, step)));
}
