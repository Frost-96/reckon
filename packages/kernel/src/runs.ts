import { logicalClockSchema } from "@reckon/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { ExecutionDb, ExecutionQueries } from "./db/database.ts";
import { runs } from "./db/schema.ts";
import type { ModelForTask } from "./executor.ts";
import { faultPointLabel, type PlannedFault, plannedFaultSchema } from "./fault-points.ts";
import { externalWaitSchema, retryPolicySchema } from "./retry.ts";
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

export const runConfigSchema = z
  .object({
    model: z
      .object({ kind: z.literal("scripted"), turns: z.array(z.array(scriptedResponse)) })
      .strict(),
    faultPlan: z.array(plannedFaultSchema).default([]),
    retryPolicy: retryPolicySchema.prefault({}),
    externalWait: externalWaitSchema.prefault({}),
    executionBudget: executionBudgetSchema.prefault({}),
    clock: logicalClockSchema.optional(),
    idleTimeoutMs: z
      .int()
      .positive()
      .default(24 * 60 * 60_000),
    arm: z.enum(arms).default("call_checkpoint"),
    businessService: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export type RunConfig = z.output<typeof runConfigSchema>;
export type RunConfigInput = z.input<typeof runConfigSchema>;

export interface Run {
  id: string;
  scenario: string;
  config: RunConfig;
  demo: boolean;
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

export function modelOfRun(db: ExecutionDb): ModelForTask {
  return async ({ taskId, runId }) => {
    const run = runId === null ? undefined : await getRun(db, runId);
    if (run === undefined) {
      throw new Error(`Task ${taskId} belongs to no run, so it has no model`);
    }
    return createTurnScriptedModel(run.config.model.turns);
  };
}
