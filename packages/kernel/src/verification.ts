import { setTimeout as sleep } from "node:timers/promises";
import type { ToolError, WriteOperationDeclaration } from "./business-package.ts";
import type { ExecutionDb } from "./db/database.ts";
import { checkpoint, type Lease } from "./lease.ts";
import { asStoredJson } from "./stored-json.ts";
import { transitionWriteIntent, type WriteIntent } from "./write-intents.ts";

export interface VerificationContext {
  db: ExecutionDb;
  lease: Lease;
  signal: AbortSignal;
  // Business (logical) time, which write deadlines are set in (ADR 0002).
  now: () => Date;
  // How long past a write's deadline verification waits, so that a request still on its way
  // has been refused by then rather than committed after the answer.
  verificationMarginMs: number;
  // Backoff: the pauses before asking again while the business service cannot tell.
  verificationRetryDelaysMs: readonly number[];
}

// Asks the business service whether a write whose outcome is unknown took effect, once it can no
// longer commit it. The heartbeat goes on meanwhile: it runs on its own timer.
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
  await waitUntil(context, intent.deadline.getTime() + context.verificationMarginMs);
  const { operationId } = intent;
  // One more question after each pause; when even the last cannot tell, a human takes over.
  for (const pauseMs of [...context.verificationRetryDelaysMs, undefined]) {
    const outcome = await operation.verify({ parameters: intent.parameters, operationId, signal });
    switch (outcome.status) {
      case "done": {
        const result = asStoredJson(outcome.result);
        return checkpoint(db, lease, (tx) =>
          transitionWriteIntent(tx, operationId, { from, to: "VERIFIED_DONE", result }),
        );
      }
      case "absent":
        return checkpoint(db, lease, (tx) =>
          transitionWriteIntent(tx, operationId, { from, to: "VERIFIED_ABSENT" }),
        );
      case "inconclusive":
        if (pauseMs !== undefined) {
          await sleep(pauseMs, undefined, { signal });
        }
    }
  }
  return checkpoint(db, lease, (tx) =>
    transitionWriteIntent(tx, operationId, { from, to: "HANDOFF", error: inconclusive }),
  );
}

export const inconclusive: ToolError = {
  code: "VERIFICATION_INCONCLUSIVE",
  message: "核验无法判断这个写操作是否已生效，已转人工",
};

function unknownOutcomeState(intent: WriteIntent): "SENT" | "UNKNOWN" {
  if (intent.state !== "SENT" && intent.state !== "UNKNOWN") {
    throw new Error(`Write intent ${intent.operationId} is ${intent.state}; its outcome is known`);
  }
  return intent.state;
}

// Until the business clock reaches `at`. Sleeping the remaining business time is never too short:
// a logical clock runs at least as fast as the wall clock.
async function waitUntil(context: VerificationContext, at: number): Promise<void> {
  for (let remaining = at - context.now().getTime(); remaining > 0; ) {
    await sleep(remaining, undefined, { signal: context.signal });
    remaining = at - context.now().getTime();
  }
}
