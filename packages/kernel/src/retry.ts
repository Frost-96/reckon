import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";

// The bounded retry policy for a business service that is briefly unavailable. Part of the run
// config, and the same for every arm.
export const retryPolicySchema = z
  .object({
    // Attempts per request, the first one included.
    maxAttempts: z.int().min(1).default(4),
    // The wait before the second attempt; each later wait is `backoffMultiplier` times longer.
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

// Waits out the backoff after the given failed attempt (1 for the first); a lost lease ends it.
// Real time for now: the logical clock (ADR 0002) is not wired in yet.
export async function backOff(
  policy: RetryPolicy,
  failedAttempt: number,
  signal: AbortSignal,
): Promise<void> {
  const ms = policy.initialBackoffMs * policy.backoffMultiplier ** (failedAttempt - 1);
  await sleep(ms, undefined, { signal });
}
