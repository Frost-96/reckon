import { logicalClockSchema } from "@reckon/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { ExecutionDb, ExecutionQueries } from "./db/database.ts";
import { runs } from "./db/schema.ts";
import type { ModelForTask } from "./executor.ts";
import { plannedFaultSchema } from "./fault-points.ts";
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

// How a run's tasks recover after a takeover (实验组): turn_rerun (A) reruns the interrupted turn
// from its start; call_checkpoint (B) goes on from the last logged step; handoff_on_failure (C)
// verifies and hands off; no_verify and no_recheck are B without verification or recheck.
export const arms = [
  "turn_rerun",
  "call_checkpoint",
  "handoff_on_failure",
  "no_verify",
  "no_recheck",
] as const;

export type Arm = (typeof arms)[number];

// What one turn may spend before the task goes to a human instead (story 53).
export const executionBudgetSchema = z
  .object({
    // Model calls one turn may make. Counted over the calls in the turn's context, so a turn
    // that a rerun starts over counts again from its start.
    modelCallsPerTurn: z.int().positive().default(20),
  })
  .strict();

export type ExecutionBudget = z.output<typeof executionBudgetSchema>;
export const defaultExecutionBudget: ExecutionBudget = executionBudgetSchema.parse({});

// What the executors serving a run's tasks need to know about the run.
export const runConfigSchema = z
  .object({
    // The scripted fake model: per turn, the responses to that turn's model calls in order.
    model: z
      .object({ kind: z.literal("scripted"), turns: z.array(z.array(scriptedResponse)) })
      .strict(),
    // Where the executor serving the run drops itself, each point at most once in the run.
    faultPlan: z.array(plannedFaultSchema).default([]),
    // For a business service that is briefly unavailable; the same for every arm.
    retryPolicy: retryPolicySchema.prefault({}),
    // For a business service that stays unavailable past the retry policy; the same for every arm.
    externalWait: externalWaitSchema.prefault({}),
    // The same for every arm unless a run sets its own.
    executionBudget: executionBudgetSchema.prefault({}),
    // Business time of the run's tasks (ADR 0002), shared with the business service: absent, it
    // is the wall clock; a faster one compresses hours of unavailability into minutes.
    clock: logicalClockSchema.optional(),
    // A task left waiting for its customer this long in business time is closed (闲置超时).
    idleTimeoutMs: z
      .int()
      .positive()
      .default(24 * 60 * 60_000),
    // The only setting that differs between the arms of an experiment: its runs share the
    // model, prompt, tools, retry policy and execution budget (story 53).
    arm: z.enum(arms).default("call_checkpoint"),
    // How the run's business service was set up (its mode and fault settings), in its own terms.
    // Recorded with the run; no executor reads it.
    businessService: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export type RunConfig = z.output<typeof runConfigSchema>;
// What a run is created from; defaults are filled in.
export type RunConfigInput = z.input<typeof runConfigSchema>;

export interface Run {
  id: string;
  scenario: string;
  config: RunConfig;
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

// The model each task's run brings. A task outside any run has none, so it cannot be served.
export function modelOfRun(db: ExecutionDb): ModelForTask {
  return async ({ taskId, runId }) => {
    const run = runId === null ? undefined : await getRun(db, runId);
    if (run === undefined) {
      throw new Error(`Task ${taskId} belongs to no run, so it has no model`);
    }
    return createTurnScriptedModel(run.config.model.turns);
  };
}
