import type { BusinessClock } from "./business-clock.ts";
import type { ToolError, WriteOperationDeclaration } from "./business-package.ts";
import type { ExecutionDb } from "./db/database.ts";
import { checkpoint, type Lease } from "./lease.ts";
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
}

export async function verifyWriteIntent(
  context: VerificationContext,
  operation: WriteOperationDeclaration,
  intent: WriteIntent,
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
  for (const pauseMs of [...context.verificationRetryDelaysMs, undefined]) {
    const outcome = await operation.verify({ parameters: intent.parameters, operationId, signal });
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
      case "inconclusive":
        if (pauseMs !== undefined) {
          await context.clock.sleep(pauseMs, signal);
        }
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
