import { and, asc, eq, sql } from "drizzle-orm";
import type { ExecutionDb, ExecutionQueries } from "./db/database.ts";
import { modelRecordings } from "./db/schema.ts";
import type { ModelCallRecorder } from "./openai-model.ts";

export interface ModelCallRecording {
  runId: string;
  taskId: string;
  requestHash: string;
  attempt: number;
  request: unknown;
  chunks: unknown[];
  createdAt: Date;
}

export function modelCallRecorder(
  db: ExecutionDb,
  at: { runId: string; taskId: string; attempt: number },
): ModelCallRecorder {
  return {
    async begin({ requestHash, request }) {
      const key = { ...at, requestHash };
      await db
        .insert(modelRecordings)
        .values({ ...key, request })
        .onConflictDoUpdate({
          target: [
            modelRecordings.runId,
            modelRecordings.requestHash,
            modelRecordings.taskId,
            modelRecordings.attempt,
          ],
          set: { request, chunks: [] },
        });
      return {
        async append(chunk) {
          await db
            .update(modelRecordings)
            .set({ chunks: sql`${modelRecordings.chunks} || jsonb_build_array(${chunk}::jsonb)` })
            .where(
              and(
                eq(modelRecordings.runId, key.runId),
                eq(modelRecordings.taskId, key.taskId),
                eq(modelRecordings.requestHash, key.requestHash),
                eq(modelRecordings.attempt, key.attempt),
              ),
            );
        },
      };
    },
  };
}

export async function listModelRecordings(
  db: ExecutionQueries,
  runId: string,
): Promise<ModelCallRecording[]> {
  return db
    .select()
    .from(modelRecordings)
    .where(eq(modelRecordings.runId, runId))
    .orderBy(asc(modelRecordings.createdAt), asc(modelRecordings.attempt));
}
