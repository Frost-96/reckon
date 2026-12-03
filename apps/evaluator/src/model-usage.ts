import type { ExecutionDb } from "@reckon/kernel";
import { steps, tasks } from "@reckon/kernel/schema";
import { and, eq, sql } from "drizzle-orm";

export interface ModelUsageReport {
  modelCalls: number;
  inputTokens: number | null;
  outputTokens: number | null;
}

function summedUsage(field: "inputTokens" | "outputTokens") {
  return sql<number | null>`(sum((${steps.output} -> 'usage' ->> ${field})::int))::int`;
}

export async function reportModelUsage(db: ExecutionDb, runId: string): Promise<ModelUsageReport> {
  const [usage] = await db
    .select({
      modelCalls: sql<number>`count(*)::int`,
      inputTokens: summedUsage("inputTokens"),
      outputTokens: summedUsage("outputTokens"),
    })
    .from(steps)
    .innerJoin(tasks, eq(tasks.id, steps.taskId))
    .where(and(eq(tasks.runId, runId), eq(steps.kind, "model")));
  return usage ?? { modelCalls: 0, inputTokens: null, outputTokens: null };
}
