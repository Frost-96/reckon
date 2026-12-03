import { and, eq, lte, sql } from "drizzle-orm";
import type { ExecutionDb } from "./db/database.ts";
import { tasks } from "./db/schema.ts";
import { releaseLeases } from "./lease.ts";
import { recordLeaseEvent } from "./lease-events.ts";
import { createSweeper, type Sweeper } from "./sweeper.ts";

export interface WatchdogOptions {
  db: ExecutionDb;
  // Pause between the end of one sweep and the start of the next.
  scanIntervalMs?: number;
  // A failed sweep is reported here and simply tried again on the next one.
  onError?: (error: unknown) => void;
}

export type Watchdog = Sweeper;

// Runs apart from the executors, so a lease still runs out when every holder is gone.
export function createWatchdog(options: WatchdogOptions): Watchdog {
  return createSweeper(
    () => expireLeases(options.db),
    options.scanIntervalMs ?? 1000,
    options.onError,
  );
}

export interface ExpiredLease {
  taskId: string;
  // The holder whose lease ran out, and the version it held.
  owner: string;
  version: number;
}

// One watchdog sweep: every RUNNING task whose lease has run out by the database clock goes
// back to READY for a peer to claim, which then recovers it. The version stays, so the next
// claim moves past the expired one.
export async function expireLeases(db: ExecutionDb): Promise<ExpiredLease[]> {
  return db.transaction(async (tx) => {
    // A row a checkpoint or heartbeat holds right now is left to the next sweep.
    const rows = await tx
      .select({ taskId: tasks.id, owner: tasks.owner, version: tasks.version })
      .from(tasks)
      .where(and(eq(tasks.state, "RUNNING"), lte(tasks.leaseUntil, sql`now()`)))
      .for("update", { skipLocked: true });
    if (rows.length === 0) {
      return [];
    }
    const expired = rows.map(({ taskId, owner, version }): ExpiredLease => {
      if (owner === null) {
        throw new Error(`RUNNING task ${taskId} has no owner`);
      }
      return { taskId, owner, version };
    });
    await releaseLeases(
      tx,
      expired.map((lease) => lease.taskId),
      { state: "READY", needsRecovery: true },
    );
    for (const lease of expired) {
      await recordLeaseEvent(tx, { ...lease, kind: "expired" });
    }
    return expired;
  });
}
