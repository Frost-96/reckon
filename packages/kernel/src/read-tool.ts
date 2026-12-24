import type { BusinessClock } from "./business-clock.ts";
import type { ReadToolDeclaration, ServiceUnavailable, ToolOutcome } from "./business-package.ts";
import type { Lease } from "./lease.ts";
import { backOff, type RetryPolicy, ServiceUnavailableError } from "./retry.ts";
import { withinTimeLimit } from "./time-limit.ts";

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

function attemptRead(
  { lease, signal: leaseSignal, retryPolicy }: ReadContext,
  tool: ReadToolDeclaration,
  parameters: unknown,
): Promise<ToolOutcome | ServiceUnavailable | TimedOut> {
  const { taskId, customerId } = lease;
  return withinTimeLimit(
    { limitMs: retryPolicy.requestTimeoutMs, leaseSignal },
    (signal) => tool.run(parameters, { taskId, customerId, signal }),
    (error) => ({ status: "timed_out", error }),
  );
}
