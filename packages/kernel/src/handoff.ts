import type { ExecutionTx } from "./db/database.ts";
import { type Lease, releaseLeases } from "./lease.ts";
import type { WriteIntent } from "./write-intents.ts";

// Why a task went to a human, recorded on the task. A write intent handed off gives its own
// reason (its error's code, e.g. VERIFICATION_INCONCLUSIVE); the kernel adds these.
export const modelCallBudgetExceeded = "MODEL_CALL_BUDGET_EXCEEDED";

// The reason a write intent handed off gives for its task.
export function handoffReasonOf(intent: WriteIntent): string {
  if (intent.error === null) {
    throw new Error(`Write intent ${intent.operationId} was handed off without a reason`);
  }
  return intent.error.code;
}

// Hands the task over to a human and gives up the lease (inside a checkpoint). No executor takes
// it again and the model is not called for it any more.
export async function handOff(tx: ExecutionTx, lease: Lease, reason: string): Promise<void> {
  await releaseLeases(tx, [lease.taskId], { state: "HANDED_OFF", handoffReason: reason });
}
