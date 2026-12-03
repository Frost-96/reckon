import type { BusinessClock } from "./business-clock.ts";
import type { ReadToolDeclaration, ServiceUnavailable, ToolOutcome } from "./business-package.ts";
import type { Lease } from "./lease.ts";
import { backOff, type RetryPolicy, ServiceUnavailableError } from "./retry.ts";

export interface ReadContext {
  lease: Lease;
  signal: AbortSignal;
  retryPolicy: RetryPolicy;
  clock: BusinessClock;
}

interface TimedOut {
  status: "timed_out";
  error: unknown;
}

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
    if (timeout.aborted && !context.signal.aborted) {
      return { status: "timed_out", error };
    }
    throw error;
  }
}
