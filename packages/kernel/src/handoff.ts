import type { ExecutionTx } from "./db/database.ts";
import { type Lease, releaseLeases } from "./lease.ts";

// Hands the task over to a human and gives up the lease (inside a checkpoint). No executor takes
// it again and the model is not called for it any more. Why: the HANDOFF write intent's error.
export async function handOff(tx: ExecutionTx, lease: Lease): Promise<void> {
  await releaseLeases(tx, [lease.taskId], { state: "HANDED_OFF" });
}
