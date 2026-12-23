import { z } from "zod";
import type { BusinessClock } from "./business-clock.ts";

export const retryPolicySchema = z
  .object({
    maxAttempts: z.int().min(1).default(4),
    initialBackoffMs: z.int().nonnegative().default(1000),
    backoffMultiplier: z.number().min(1).default(2),
    requestTimeoutMs: z.int().positive().default(3000),
  })
  .strict();

export type RetryPolicy = z.output<typeof retryPolicySchema>;
export type RetryPolicyInput = z.input<typeof retryPolicySchema>;

export const defaultRetryPolicy: RetryPolicy = retryPolicySchema.parse({});

export const modelRetryPolicySchema = z
  .object({
    maxAttempts: z.int().min(1).default(4),
    initialBackoffMs: z.int().nonnegative().default(2000),
    backoffMultiplier: z.number().min(1).default(2),
    chunkGapTimeoutMs: z.int().positive().default(30_000),
  })
  .strict();

export type ModelRetryPolicy = z.output<typeof modelRetryPolicySchema>;
export type ModelRetryPolicyInput = z.input<typeof modelRetryPolicySchema>;

export const externalWaitSchema = z
  .object({
    initialProbeDelayMs: z.int().positive().default(60_000),
    probeBackoffMultiplier: z.number().min(1).default(2),
    maxProbeDelayMs: z
      .int()
      .positive()
      .default(30 * 60_000),
    maxWaitMs: z
      .int()
      .positive()
      .default(6 * 60 * 60_000),
  })
  .strict();

export type ExternalWait = z.output<typeof externalWaitSchema>;
export type ExternalWaitInput = z.input<typeof externalWaitSchema>;
export const defaultExternalWait: ExternalWait = externalWaitSchema.parse({});

export class ServiceUnavailableError extends Error {
  readonly target: string;
  readonly attempts: number;

  constructor(target: string, attempts: number, cause: unknown) {
    super(`${target} could not reach the business service in ${attempts} attempts`, { cause });
    this.name = "ServiceUnavailableError";
    this.target = target;
    this.attempts = attempts;
  }
}

export async function backOff(
  context: { retryPolicy: RetryPolicy; clock: BusinessClock; signal?: AbortSignal },
  failedAttempt: number,
): Promise<void> {
  const policy = context.retryPolicy;
  const ms = policy.initialBackoffMs * policy.backoffMultiplier ** (failedAttempt - 1);
  await context.clock.sleep(ms, context.signal);
}
