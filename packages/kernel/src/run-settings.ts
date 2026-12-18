import type { LogicalClock } from "@reckon/shared";
import { type ArmBehaviour, behaviourOf } from "./arm.ts";
import type { ExternalWait, ModelRetryPolicy, RetryPolicy } from "./retry.ts";
import { type ExecutionBudget, type RunConfig, runConfigSchema } from "./runs.ts";

export interface RunSettings {
  arm: ArmBehaviour;
  clock: LogicalClock | undefined;
  retryPolicy: RetryPolicy;
  modelRetryPolicy: ModelRetryPolicy;
  externalWait: ExternalWait;
  executionBudget: ExecutionBudget;
  idleTimeoutMs: number;
}

const runlessDefaults = runConfigSchema
  .omit({ model: true, faultPlan: true, businessService: true })
  .parse({});

export function runSettings(config: RunConfig | undefined): RunSettings {
  const {
    arm,
    clock,
    retryPolicy,
    modelRetryPolicy,
    externalWait,
    executionBudget,
    idleTimeoutMs,
  } = config ?? runlessDefaults;
  return {
    arm: behaviourOf(arm),
    clock,
    retryPolicy,
    modelRetryPolicy,
    externalWait,
    executionBudget,
    idleTimeoutMs,
  };
}
