import { asc, eq } from "drizzle-orm";
import type { ExecutionQueries } from "./db/database.ts";
import { turnReruns } from "./db/schema.ts";
import type { NewStep } from "./step-log.ts";

export interface InheritedRead {
  seq: number;
  tool: string;
}

export interface TurnRerunRecord {
  taskId: string;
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

export function rerunDiscards(rerun: RerunBounds, step: NewStep): boolean {
  return step.turn === rerun.turn && step.attempt < rerun.version;
}

export function keptSteps<S extends NewStep>(
  steps: readonly S[],
  reruns: readonly RerunBounds[],
): S[] {
  return steps.filter((step) => !reruns.some((rerun) => rerunDiscards(rerun, step)));
}
