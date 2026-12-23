import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";
import type { ExecutionDb, ExecutionTx } from "./db/database.ts";
import { leaseEvents, runs, tasks } from "./db/schema.ts";
import { countLeaseExpiries, recordLeaseEvent, recordLeaseEventOnce } from "./lease-events.ts";
import { type LeaseTiming, leaseTimingSchema } from "./runs.ts";

export interface Lease {
  taskId: string;
  customerId: string;
  runId: string | null;
  turn: number;
  owner: string;
  version: number;
  timing: LeaseTiming;
  needsRecovery: boolean;
  recoveringFrom: "lease_expired" | "external_wait" | null;
  turnExpiries: number;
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

async function timingOfRun(
  tx: ExecutionTx,
  runId: string | null,
  defaultLease: LeaseTiming,
): Promise<LeaseTiming> {
  if (runId === null) {
    return defaultLease;
  }
  const [run] = await tx
    .select({ lease: sql<unknown>`${runs.config} -> 'lease'` })
    .from(runs)
    .where(eq(runs.id, runId));
  return leaseTimingSchema.optional().parse(run?.lease ?? undefined) ?? defaultLease;
}

export async function claimTask(
  db: ExecutionDb,
  owner: string,
  defaultLease: LeaseTiming,
): Promise<Lease | undefined> {
  return db.transaction(async (tx) => {
    const [candidate] = await tx
      .select({ id: tasks.id, runId: tasks.runId })
      .from(tasks)
      .where(eq(tasks.state, "READY"))
      .orderBy(asc(tasks.updatedAt), asc(tasks.id))
      .limit(1)
      .for("update", { skipLocked: true });
    if (candidate === undefined) {
      return undefined;
    }
    const timing = await timingOfRun(tx, candidate.runId, defaultLease);
    const [claimed] = await tx
      .update(tasks)
      .set({
        state: "RUNNING",
        owner,
        leaseUntil: leaseUntilFromNow(timing.seconds),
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
    const turnExpiries = claimed.needsRecovery
      ? await countLeaseExpiries(tx, claimed.id, claimed.turn)
      : 0;
    return {
      taskId: claimed.id,
      customerId: claimed.customerId,
      runId: claimed.runId,
      turn: claimed.turn,
      owner,
      version: claimed.version,
      timing,
      needsRecovery: claimed.needsRecovery,
      recoveringFrom,
      turnExpiries,
      externalWaitSince: claimed.externalWaitSince,
      externalWaits: claimed.externalWaits,
    };
  });
}

function isHeld(lease: Lease) {
  return and(
    eq(tasks.id, lease.taskId),
    eq(tasks.owner, lease.owner),
    eq(tasks.version, lease.version),
    eq(tasks.state, "RUNNING"),
    gt(tasks.leaseUntil, sql`now()`),
  );
}

export async function renewLease(db: ExecutionDb, lease: Lease): Promise<boolean> {
  const renewed = await db
    .update(tasks)
    .set({ leaseUntil: leaseUntilFromNow(lease.timing.seconds) })
    .where(isHeld(lease))
    .returning({ id: tasks.id });
  return renewed.length > 0;
}

export async function checkpoint<T>(
  db: ExecutionDb,
  lease: Lease,
  write: (tx: ExecutionTx) => Promise<T>,
): Promise<T> {
  const written = await db.transaction(async (tx) => {
    const [held] = await tx.select({ id: tasks.id }).from(tasks).where(isHeld(lease)).for("update");
    return held === undefined ? undefined : { value: await write(tx) };
  });
  if (written === undefined) {
    const { taskId, version, owner } = lease;
    await db.transaction((tx) =>
      recordLeaseEventOnce(tx, { taskId, version, kind: "fenced", owner }),
    );
    throw new LeaseLostError(lease.taskId);
  }
  return written.value;
}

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
  | { state: "HANDED_OFF"; handoffReason: string }
  | { state: "CLOSED" };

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

export async function releaseToCustomer(tx: ExecutionTx, lease: Lease): Promise<void> {
  await releaseLeases(tx, [lease.taskId], {
    state: "WAITING_USER",
    externalWaitSince: null,
    externalWaits: 0,
  });
}
