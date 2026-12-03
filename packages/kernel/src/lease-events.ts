import { asc, eq } from "drizzle-orm";
import type { ExecutionQueries } from "./db/database.ts";
import { type leaseEventKinds, leaseEvents } from "./db/schema.ts";

export type LeaseEventKind = (typeof leaseEventKinds)[number];

export interface LeaseEvent {
  taskId: string;
  version: number;
  kind: LeaseEventKind;
  owner: string;
  at: Date;
}

export async function recordLeaseEvent(
  db: ExecutionQueries,
  event: Omit<LeaseEvent, "at">,
): Promise<void> {
  await db.insert(leaseEvents).values(event);
}

export async function listLeaseEvents(db: ExecutionQueries, taskId: string): Promise<LeaseEvent[]> {
  return db
    .select({
      taskId: leaseEvents.taskId,
      version: leaseEvents.version,
      kind: leaseEvents.kind,
      owner: leaseEvents.owner,
      at: leaseEvents.at,
    })
    .from(leaseEvents)
    .where(eq(leaseEvents.taskId, taskId))
    .orderBy(asc(leaseEvents.id));
}
