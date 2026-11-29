import { eq, sql } from "drizzle-orm";
import type { ExecutionTx } from "./db/database.ts";
import { tasks } from "./db/schema.ts";
import type { Lease } from "./lease.ts";

// Hands the task over to a human and gives up the lease (inside a checkpoint). No executor takes
// it again and the model is not called for it any more. Why: the HANDOFF write intent's error.
export async function handOff(tx: ExecutionTx, lease: Lease): Promise<void> {
  await tx
    .update(tasks)
    .set({ state: "HANDED_OFF", owner: null, leaseUntil: null, updatedAt: sql`now()` })
    .where(eq(tasks.id, lease.taskId));
}
