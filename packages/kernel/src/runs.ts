import { logicalClockSchema } from "@reckon/shared";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { ExecutionDb, ExecutionQueries } from "./db/database.ts";
import { runs, tasks } from "./db/schema.ts";
import type { ModelForTask } from "./executor.ts";
import { faultPointLabel, type PlannedFault, plannedFaultSchema } from "./fault-points.ts";
import { bailianBaseUrl, createOpenAiModel, pinnedModel } from "./openai-model.ts";
import { modelCallRecorder } from "./recordings.ts";
import { createReplayModel, modelRecordingSchema } from "./replay.ts";
import { externalWaitSchema, modelRetryPolicySchema, retryPolicySchema } from "./retry.ts";
import { createTurnScriptedModel } from "./scripted-model.ts";

const scriptedToolCall = z
  .object({
    id: z.string().min(1).optional(),
    name: z.string().min(1),
    arguments: z.record(z.string(), z.unknown()),
  })
  .strict();

const scriptedResponse = z
  .object({
    content: z.string().optional(),
    toolCalls: z.array(scriptedToolCall).optional(),
  })
  .strict();

export const scriptedTurnsSchema = z.array(z.array(scriptedResponse));

const modelSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("scripted"), turns: scriptedTurnsSchema }).strict(),
  z.object({ kind: z.literal("real"), model: z.string().min(1).default(pinnedModel) }).strict(),
  z.object({ kind: z.literal("replay"), recording: modelRecordingSchema }).strict(),
]);

export type ModelConfig = z.output<typeof modelSchema>;

export const arms = [
  "turn_rerun",
  "call_checkpoint",
  "handoff_on_failure",
  "no_verify",
  "no_recheck",
] as const;

export type Arm = (typeof arms)[number];

export const executionBudgetSchema = z
  .object({
    modelCallsPerTurn: z.int().positive().default(20),
  })
  .strict();

export type ExecutionBudget = z.output<typeof executionBudgetSchema>;
export const defaultExecutionBudget: ExecutionBudget = executionBudgetSchema.parse({});

export const leaseTimingSchema = z
  .object({
    seconds: z.number().positive(),
    heartbeatIntervalMs: z.int().positive(),
  })
  .strict()
  .refine((timing) => timing.heartbeatIntervalMs < timing.seconds * 1000, {
    message: "The heartbeat interval must be shorter than the lease, or every lease runs out",
  });

export type LeaseTiming = z.output<typeof leaseTimingSchema>;

export const runConfigSchema = z
  .object({
    model: modelSchema,
    faultPlan: z.array(plannedFaultSchema).default([]),
    retryPolicy: retryPolicySchema.prefault({}),
    modelRetryPolicy: modelRetryPolicySchema.prefault({}),
    externalWait: externalWaitSchema.prefault({}),
    executionBudget: executionBudgetSchema.prefault({}),
    clock: logicalClockSchema.optional(),
    idleTimeoutMs: z
      .int()
      .positive()
      .default(24 * 60 * 60_000),
    arm: z.enum(arms).default("call_checkpoint"),
    lease: leaseTimingSchema.optional(),
    businessService: z.record(z.string(), z.unknown()).optional(),
    seed: z.string().min(1).optional(),
  })
  .strict();

export type RunConfig = z.output<typeof runConfigSchema>;
export type RunConfigInput = z.input<typeof runConfigSchema>;

export interface ReplayDivergence {
  taskId: string;
  turn: number;
  modelCall: number;
  requestHash: string;
}

export interface Run {
  id: string;
  scenario: string;
  config: RunConfig;
  demo: boolean;
  voidedAt: Date | null;
  divergence: ReplayDivergence | null;
  createdAt: Date;
}

export class RunNotFoundError extends Error {
  readonly runId: string;

  constructor(runId: string) {
    super(`Run ${runId} not found`);
    this.name = "RunNotFoundError";
    this.runId = runId;
  }
}

export async function createRun(
  db: ExecutionDb,
  input: { scenario: string; config: RunConfigInput },
): Promise<Run> {
  const config = runConfigSchema.parse(input.config);
  const [run] = await db.insert(runs).values({ scenario: input.scenario, config }).returning();
  if (run === undefined) {
    throw new Error("Run insert returned no row");
  }
  return { ...run, config };
}

export async function getRun(db: ExecutionQueries, runId: string): Promise<Run | undefined> {
  const [run] = await db.select().from(runs).where(eq(runs.id, runId));
  return run === undefined ? undefined : { ...run, config: runConfigSchema.parse(run.config) };
}

export class FaultAlreadyPlannedError extends Error {
  readonly runId: string;
  readonly faultPoint: string;

  constructor(runId: string, faultPoint: string) {
    super(`Run ${runId} already plans a fault at ${faultPoint}, which fires only once per run`);
    this.name = "FaultAlreadyPlannedError";
    this.runId = runId;
    this.faultPoint = faultPoint;
  }
}

export async function markDemoRun(db: ExecutionQueries, runId: string): Promise<void> {
  const marked = await db
    .update(runs)
    .set({ demo: true })
    .where(eq(runs.id, runId))
    .returning({ id: runs.id });
  if (marked.length === 0) {
    throw new RunNotFoundError(runId);
  }
}

export async function planDemoFault(
  db: ExecutionDb,
  runId: string,
  fault: PlannedFault,
): Promise<PlannedFault[]> {
  return db.transaction(async (tx) => {
    const [run] = await tx.select().from(runs).where(eq(runs.id, runId)).for("update");
    if (run === undefined) {
      throw new RunNotFoundError(runId);
    }
    const config = runConfigSchema.parse(run.config);
    const label = faultPointLabel(fault);
    if (config.faultPlan.some((planned) => faultPointLabel(planned) === label)) {
      throw new FaultAlreadyPlannedError(runId, label);
    }
    const faultPlan = [...config.faultPlan, fault];
    await tx
      .update(runs)
      .set({ config: { ...config, faultPlan }, demo: true })
      .where(eq(runs.id, runId));
    return faultPlan;
  });
}

export async function voidRun(
  db: ExecutionQueries,
  runId: string,
  divergence: ReplayDivergence,
): Promise<void> {
  await db
    .update(runs)
    .set({ voidedAt: sql`now()`, divergence })
    .where(and(eq(runs.id, runId), isNull(runs.voidedAt)));
}

export async function operationNamespaceOf(
  db: ExecutionQueries,
  taskId: string,
  run: Run | undefined,
): Promise<string> {
  const seed = run?.config.seed;
  if (run === undefined || seed === undefined) {
    return taskId;
  }
  const inRun = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.runId, run.id))
    .orderBy(asc(tasks.createdAt), asc(tasks.id));
  const ordinal = inRun.findIndex((task) => task.id === taskId) + 1;
  if (ordinal === 0) {
    throw new Error(`Task ${taskId} is not in run ${run.id}`);
  }
  return `${seed}#${ordinal}`;
}

export interface RealModelAccess {
  apiKey?: string | undefined;
  fetch?: typeof globalThis.fetch;
}

export function modelOfRun(db: ExecutionDb, access: RealModelAccess = {}): ModelForTask {
  return async ({ taskId, runId, attempt }) => {
    const run = runId === null ? undefined : await getRun(db, runId);
    if (run === undefined) {
      throw new Error(`Task ${taskId} belongs to no run, so it has no model`);
    }
    const { model } = run.config;
    switch (model.kind) {
      case "scripted":
        return createTurnScriptedModel(model.turns);
      case "replay":
        return createReplayModel(model.recording);
      case "real":
        return createOpenAiModel({
          fetch: access.fetch ?? globalThis.fetch,
          baseURL: bailianBaseUrl,
          apiKey: access.apiKey ?? "",
          model: model.model,
          recorder: modelCallRecorder(db, { runId: run.id, taskId, attempt }),
        });
    }
  };
}
