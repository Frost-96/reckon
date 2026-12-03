import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";
import type { ExecutionDb, ExecutionTx } from "./db/database.ts";
import { leaseEvents, tasks } from "./db/schema.ts";
import { recordLeaseEvent } from "./lease-events.ts";

export interface Lease {
  taskId: string;
  customerId: string;
  runId: string | null;
  turn: number;
  owner: string;
  version: number;
  // The previous holder's lease ran out, or the task waited for the business service: this holder
  // recovers the task before going on.
  needsRecovery: boolean;
  // What the recovery follows: the previous lease running out (also when that holder was
  // serving a probe), or the wait; null when no recovery is needed.
  recoveringFrom: "lease_expired" | "external_wait" | null;
  // When the turn first went to wait for the business service (business time), and how often it
  // did; null and 0 while it has not.
  externalWaitSince: Date | null;
  externalWaits: number;
}

export class LeaseLostError extends Error {
  readonly taskId: string;

  constructor(taskId: string) {
    super(`Lease on task ${taskId} is no longer held`);
    this.name = "LeaseLostError";
    this.taskId = taskId;
  }
}

function leaseUntilFromNow(leaseSeconds: number) {
  return sql`now() + make_interval(secs => ${leaseSeconds})`;
}

export async function claimTask(
  db: ExecutionDb,
  owner: string,
  leaseSeconds: number,
): Promise<Lease | undefined> {
  return db.transaction(async (tx) => {
    const [candidate] = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.state, "READY"))
      .orderBy(asc(tasks.updatedAt), asc(tasks.id))
      .limit(1)
      .for("update", { skipLocked: true });
    if (candidate === undefined) {
      return undefined;
    }
    const [claimed] = await tx
      .update(tasks)
      .set({
        state: "RUNNING",
        owner,
        leaseUntil: leaseUntilFromNow(leaseSeconds),
        version: sql`${tasks.version} + 1`,
        updatedAt: sql`now()`,
      })
      .where(eq(tasks.id, candidate.id))
      .returning();
    if (claimed === undefined) {
      throw new Error(`Claimed task ${candidate.id} vanished`);
    }
    await recordLeaseEvent(tx, {
      taskId: claimed.id,
      version: claimed.version,
      kind: "claimed",
      owner,
    });
    let recoveringFrom: Lease["recoveringFrom"] = null;
    if (claimed.needsRecovery) {
      const [expired] = await tx
        .select({ version: leaseEvents.version })
        .from(leaseEvents)
        .where(
          and(
            eq(leaseEvents.taskId, claimed.id),
            eq(leaseEvents.version, claimed.version - 1),
            eq(leaseEvents.kind, "expired"),
          ),
        );
      recoveringFrom = expired === undefined ? "external_wait" : "lease_expired";
    }
    return {
      taskId: claimed.id,
      customerId: claimed.customerId,
      runId: claimed.runId,
      turn: claimed.turn,
      owner,
      version: claimed.version,
      needsRecovery: claimed.needsRecovery,
      recoveringFrom,
      externalWaitSince: claimed.externalWaitSince,
      externalWaits: claimed.externalWaits,
    };
  });
}

// Held means: still the owner at the claimed version, and not expired by the database clock.
function isHeld(lease: Lease) {
  return and(
    eq(tasks.id, lease.taskId),
    eq(tasks.owner, lease.owner),
    eq(tasks.version, lease.version),
    eq(tasks.state, "RUNNING"),
    gt(tasks.leaseUntil, sql`now()`),
  );
}

// False once the lease is no longer held; it is then never renewed again.
export async function renewLease(
  db: ExecutionDb,
  lease: Lease,
  leaseSeconds: number,
): Promise<boolean> {
  const renewed = await db
    .update(tasks)
    .set({ leaseUntil: leaseUntilFromNow(leaseSeconds) })
    .where(isHeld(lease))
    .returning({ id: tasks.id });
  return renewed.length > 0;
}

// Runs `write` in one transaction with the version check; a lease no longer held rejects it all.
export async function checkpoint<T>(
  db: ExecutionDb,
  lease: Lease,
  write: (tx: ExecutionTx) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    const [held] = await tx.select({ id: tasks.id }).from(tasks).where(isHeld(lease)).for("update");
    if (held === undefined) {
      throw new LeaseLostError(lease.taskId);
    }
    return write(tx);
  });
}

// Where a task goes when its lease is given up. READY only after the holder's lease ran out, so
// the next holder recovers it; so does the one taking it after it waited for the business service.
// Back with the customer, the turn is over and so is any wait of it.
export type LeaseRelease =
  | { state: "READY"; needsRecovery: true }
  | { state: "WAITING_USER"; externalWaitSince: null; externalWaits: 0 }
  | {
      state: "WAITING_EXTERNAL";
      needsRecovery: true;
      externalWaitSince: Date;
      externalWaits: number;
      nextProbeAt: Date;
    }
  | { state: "HANDED_OFF"; handoffReason: string };

// Gives up the lease on the tasks and moves them on, inside the caller's transaction.
export async function releaseLeases(
  tx: ExecutionTx,
  taskIds: readonly string[],
  release: LeaseRelease,
): Promise<void> {
  await tx
    .update(tasks)
    .set({ ...release, owner: null, leaseUntil: null, updatedAt: sql`now()` })
    .where(inArray(tasks.id, [...taskIds]));
}

// Hands the task back to the customer and gives up the lease (inside a checkpoint).
export async function releaseToCustomer(tx: ExecutionTx, lease: Lease): Promise<void> {
  await releaseLeases(tx, [lease.taskId], {
    state: "WAITING_USER",
    externalWaitSince: null,
    externalWaits: 0,
  });
}
