import { and, eq, lte, sql } from "drizzle-orm";
import type { ExecutionDb } from "./db/database.ts";
import { tasks } from "./db/schema.ts";
import { releaseLeases } from "./lease.ts";
import { recordLeaseEvent } from "./lease-events.ts";
import { createSweeper, type Sweeper } from "./sweeper.ts";

export interface WatchdogOptions {
  db: ExecutionDb;
  scanIntervalMs?: number;
  onError?: (error: unknown) => void;
}

export type Watchdog = Sweeper;

export function createWatchdog(options: WatchdogOptions): Watchdog {
  return createSweeper(
    () => expireLeases(options.db),
    options.scanIntervalMs ?? 1000,
    options.onError,
  );
}

export interface ExpiredLease {
  taskId: string;
  owner: string;
  version: number;
}

export async function expireLeases(db: ExecutionDb): Promise<ExpiredLease[]> {
  return db.transaction(async (tx) => {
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
