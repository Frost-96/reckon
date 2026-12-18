import type { ExecutionDb, ExecutionQueries } from "@reckon/kernel";
import { experimentRuns, experiments, runs } from "@reckon/kernel/schema";
import { asc, desc, eq, sql } from "drizzle-orm";
import { type RunRecord, runRecordSchema } from "./run-record.ts";
import { type ExperimentSummary, summarizeExperiment } from "./summary.ts";

export interface Experiment {
  id: string;
  name: string;
  settings: unknown;
  createdAt: Date;
}

export interface ListedExperiment extends Experiment {
  runs: number;
}

export interface ExperimentExport extends ExperimentSummary {
  experiment: Experiment;
}

export async function createExperiment(
  db: ExecutionDb,
  input: { name: string; settings: unknown },
): Promise<Experiment> {
  const [created] = await db.insert(experiments).values(input).returning();
  if (created === undefined) {
    throw new Error("Experiment insert returned no row");
  }
  return created;
}

export async function recordExperimentRun(
  db: ExecutionDb,
  experimentId: string,
  record: RunRecord,
): Promise<void> {
  const parsed = runRecordSchema.parse(record);
  await db.insert(experimentRuns).values({ experimentId, runId: parsed.runId, record: parsed });
}

export async function listExperiments(db: ExecutionQueries): Promise<ListedExperiment[]> {
  return db
    .select({
      id: experiments.id,
      name: experiments.name,
      settings: experiments.settings,
      createdAt: experiments.createdAt,
      runs: sql<number>`(select count(*)::int from ${experimentRuns} where ${experimentRuns.experimentId} = ${experiments.id})`,
    })
    .from(experiments)
    .orderBy(desc(experiments.createdAt), desc(experiments.id));
}

export async function exportExperiment(
  db: ExecutionQueries,
  experimentId: string,
): Promise<ExperimentExport | undefined> {
  const [experiment] = await db.select().from(experiments).where(eq(experiments.id, experimentId));
  if (experiment === undefined) {
    return undefined;
  }
  const rows = await db
    .select({ record: experimentRuns.record, markedDemo: runs.demo })
    .from(experimentRuns)
    .leftJoin(runs, eq(runs.id, experimentRuns.runId))
    .where(eq(experimentRuns.experimentId, experimentId))
    .orderBy(asc(experimentRuns.recordedAt), asc(experimentRuns.runId));
  const records = rows.map(({ record, markedDemo }) => {
    const parsed = runRecordSchema.parse(record);
    return markedDemo === true ? { ...parsed, demo: true } : parsed;
  });
  return { experiment, ...summarizeExperiment(records) };
}
