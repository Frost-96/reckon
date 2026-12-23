import type { BusinessClock } from "./business-clock.ts";
import type {
  ToolError,
  VerificationOutcome,
  WriteOperationDeclaration,
} from "./business-package.ts";
import type { ExecutionDb } from "./db/database.ts";
import { checkpoint, type Lease } from "./lease.ts";
import { type RetryPolicy, ServiceUnavailableError } from "./retry.ts";
import { asStoredJson } from "./stored-json.ts";
import {
  hasUnknownOutcome,
  transitionWriteIntent,
  type UnknownOutcomeState,
  type WriteIntent,
} from "./write-intents.ts";

export interface VerificationContext {
  db: ExecutionDb;
  lease: Lease;
  signal: AbortSignal;
  clock: BusinessClock;
  verificationMarginMs: number;
  verificationRetryDelaysMs: readonly number[];
  retryPolicy: RetryPolicy;
}

export type WhenUnanswered = "wait_external" | "hand_off";

interface TimedOut {
  status: "timed_out";
  error: unknown;
}

export async function verifyWriteIntent(
  context: VerificationContext,
  operation: WriteOperationDeclaration,
  intent: WriteIntent,
  whenUnanswered: WhenUnanswered,
): Promise<WriteIntent> {
  const { db, lease, signal } = context;
  const from = unknownOutcomeState(intent);
  if (intent.deadline === null) {
    throw new Error(`Write intent ${intent.operationId} was sent without a deadline`);
  }
  await context.clock.waitUntil(
    context.clock.afterReal(context.verificationMarginMs, intent.deadline).getTime(),
    signal,
  );
  const { operationId } = intent;
  const pausesMs = [...context.verificationRetryDelaysMs, undefined];
  for (const pauseMs of pausesMs) {
    const outcome = await attemptVerification(context, operation, intent);
    switch (outcome.status) {
      case "done": {
        const result = asStoredJson(outcome.result);
        return checkpoint(db, lease, (tx) =>
          transitionWriteIntent(
            tx,
            { taskId: lease.taskId, operationId },
            { from, to: "VERIFIED_DONE", result },
          ),
        );
      }
      case "absent":
        return checkpoint(db, lease, (tx) =>
          transitionWriteIntent(
            tx,
            { taskId: lease.taskId, operationId },
            { from, to: "VERIFIED_ABSENT" },
          ),
        );
      case "unavailable":
      case "timed_out":
        if (pauseMs === undefined && whenUnanswered === "wait_external") {
          throw new ServiceUnavailableError(operation.name, pausesMs.length, outcome.error);
        }
    }
    if (pauseMs !== undefined) {
      await context.clock.sleep(pauseMs, signal);
    }
  }
  return checkpoint(db, lease, (tx) =>
    transitionWriteIntent(
      tx,
      { taskId: lease.taskId, operationId },
      { from, to: "HANDOFF", error: inconclusive },
    ),
  );
}

async function attemptVerification(
  { signal, retryPolicy }: VerificationContext,
  operation: WriteOperationDeclaration,
  { parameters, operationId }: WriteIntent,
): Promise<VerificationOutcome | TimedOut> {
  const timeout = AbortSignal.timeout(retryPolicy.requestTimeoutMs);
  try {
    const asked = AbortSignal.any([signal, timeout]);
    return await Promise.race([
      operation.verify({ parameters, operationId, signal: asked }),
      rejectedOnAbort(asked),
    ]);
  } catch (error) {
    if (timeout.aborted && !signal.aborted) {
      return { status: "timed_out", error };
    }
    throw error;
  }
}

function rejectedOnAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.throwIfAborted();
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

export const inconclusive: ToolError = {
  code: "VERIFICATION_INCONCLUSIVE",
  message: "核验无法判断这个写操作是否已生效，已转人工",
};

function unknownOutcomeState(intent: WriteIntent): UnknownOutcomeState {
  if (!hasUnknownOutcome(intent)) {
    throw new Error(`Write intent ${intent.operationId} is ${intent.state}; its outcome is known`);
  }
  return intent.state;
}
