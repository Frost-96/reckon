import { z } from "zod";
import type { BusinessClock } from "./business-clock.ts";

// The bounded retry policy for a business service that is briefly unavailable. Part of the run
// config, and the same for every arm.
export const retryPolicySchema = z
  .object({
    // Attempts per request, the first one included.
    maxAttempts: z.int().min(1).default(4),
    // The wait before the second attempt, in business time; each later wait is
    // `backoffMultiplier` times longer.
    initialBackoffMs: z.int().nonnegative().default(1000),
    backoffMultiplier: z.number().min(1).default(2),
    // A read that has not answered by then is abandoned and retried; a write that has not is
    // left with an unknown outcome (verified, or sent again by the no_verify arm).
    requestTimeoutMs: z.int().positive().default(3000),
  })
  .strict();

export type RetryPolicy = z.output<typeof retryPolicySchema>;
export type RetryPolicyInput = z.input<typeof retryPolicySchema>;

export const defaultRetryPolicy: RetryPolicy = retryPolicySchema.parse({});

// Long unavailability (长时间不可用): when the business service is still unavailable after the
// retry policy's last attempt, the task waits for it without holding an executor. The scheduler
// puts it back to READY at each probe, in business time with exponential backoff; the executor
// that claims it recovers it (verify, then recheck) and tries again. Past the longest wait the
// task goes to a human. All of it in business (logical) time (ADR 0002). Part of the run config,
// and the same for every arm.
export const externalWaitSchema = z
  .object({
    // The first probe comes this long after the task first went to wait; each later one
    // `probeBackoffMultiplier` times later than the one before, but never more than
    // `maxProbeDelayMs` apart.
    initialProbeDelayMs: z.int().positive().default(60_000),
    probeBackoffMultiplier: z.number().min(1).default(2),
    maxProbeDelayMs: z
      .int()
      .positive()
      .default(30 * 60_000),
    // How long a turn waits at most, counted from when it first went to wait; a probe still
    // failing then hands the task off.
    maxWaitMs: z
      .int()
      .positive()
      .default(6 * 60 * 60_000),
  })
  .strict();

export type ExternalWait = z.output<typeof externalWaitSchema>;
export type ExternalWaitInput = z.input<typeof externalWaitSchema>;
export const defaultExternalWait: ExternalWait = externalWaitSchema.parse({});

// The business service was still unavailable after the last attempt the policy allows.
export class ServiceUnavailableError extends Error {
  // The read tool or write operation that could not get through.
  readonly target: string;
  readonly attempts: number;

  constructor(target: string, attempts: number, cause: unknown) {
    super(`${target} could not reach the business service in ${attempts} attempts`, { cause });
    this.name = "ServiceUnavailableError";
    this.target = target;
    this.attempts = attempts;
  }
}

// Waits out the backoff after the given failed attempt (1 for the first), in business time (ADR
// 0002); a lost lease ends it.
export async function backOff(
  context: { retryPolicy: RetryPolicy; clock: BusinessClock; signal: AbortSignal },
  failedAttempt: number,
): Promise<void> {
  const policy = context.retryPolicy;
  const ms = policy.initialBackoffMs * policy.backoffMultiplier ** (failedAttempt - 1);
  await context.clock.sleep(ms, context.signal);
}
