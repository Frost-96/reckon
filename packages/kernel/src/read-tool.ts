import type { BusinessClock } from "./business-clock.ts";
import type { ReadToolDeclaration, ServiceUnavailable, ToolOutcome } from "./business-package.ts";
import type { Lease } from "./lease.ts";
import { backOff, type RetryPolicy, ServiceUnavailableError } from "./retry.ts";

export interface ReadContext {
  lease: Lease;
  // Aborted when the lease is lost.
  signal: AbortSignal;
  retryPolicy: RetryPolicy;
  // Business time, which backoffs count (ADR 0002).
  clock: BusinessClock;
}

// The attempt was abandoned at the retry policy's timeout.
interface TimedOut {
  status: "timed_out";
  error: unknown;
}

// Runs a read tool until the business service answers, within the retry policy. A read has no
// effect, so an attempt turned away or not answered in time is simply made again.
export async function runReadTool(
  context: ReadContext,
  tool: ReadToolDeclaration,
  parameters: unknown,
): Promise<ToolOutcome> {
  const { retryPolicy } = context;
  for (let attempt = 1; ; attempt++) {
    const outcome = await attemptRead(context, tool, parameters);
    if (!("status" in outcome)) {
      return outcome;
    }
    if (attempt >= retryPolicy.maxAttempts) {
      throw new ServiceUnavailableError(tool.name, attempt, outcome.error);
    }
    await backOff(context, attempt);
  }
}

async function attemptRead(
  context: ReadContext,
  tool: ReadToolDeclaration,
  parameters: unknown,
): Promise<ToolOutcome | ServiceUnavailable | TimedOut> {
  const { lease } = context;
  const timeout = AbortSignal.timeout(context.retryPolicy.requestTimeoutMs);
  try {
    return await tool.run(parameters, {
      taskId: lease.taskId,
      customerId: lease.customerId,
      signal: AbortSignal.any([context.signal, timeout]),
    });
  } catch (error) {
    // Whatever the tool made of the abort, only the timeout is ours to retry.
    if (timeout.aborted && !context.signal.aborted) {
      return { status: "timed_out", error };
    }
    throw error;
  }
}
