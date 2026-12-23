import { and, asc, eq, max, sql } from "drizzle-orm";
import type { ExecutionQueries } from "./db/database.ts";
import { type leaseEventKinds, leaseEvents, timelineEvents } from "./db/schema.ts";
import { recordTimelineEventAtTaskTurn } from "./timeline.ts";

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
  await recordOnTimeline(db, event);
}

export async function recordLeaseEventOnce(
  db: ExecutionQueries,
  event: Omit<LeaseEvent, "at">,
): Promise<void> {
  const recorded = await db
    .insert(leaseEvents)
    .values(event)
    .onConflictDoNothing()
    .returning({ id: leaseEvents.id });
  if (recorded.length > 0) {
    await recordOnTimeline(db, event);
  }
}

async function recordOnTimeline(
  db: ExecutionQueries,
  { taskId, version, kind, owner }: Omit<LeaseEvent, "at">,
): Promise<void> {
  await recordTimelineEventAtTaskTurn(db, taskId, { kind: "lease", version, event: kind, owner });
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

export async function countLeaseExpiries(
  db: ExecutionQueries,
  taskId: string,
  turn: number,
): Promise<number> {
  const expiry = { kind: "lease", event: "expired", turn };
  return db.$count(
    timelineEvents,
    and(
      eq(timelineEvents.taskId, taskId),
      sql`${timelineEvents.entry} @> ${JSON.stringify(expiry)}::jsonb`,
    ),
  );
}

export async function isTakenOver(
  db: ExecutionQueries,
  stalled: { taskId: string; owner: string },
): Promise<boolean> {
  const latestClaimVersion = (owner?: string) =>
    db
      .select({ version: max(leaseEvents.version) })
      .from(leaseEvents)
      .where(
        and(
          eq(leaseEvents.taskId, stalled.taskId),
          eq(leaseEvents.kind, "claimed"),
          owner === undefined ? undefined : eq(leaseEvents.owner, owner),
        ),
      );
  const [[held], [latest]] = await Promise.all([
    latestClaimVersion(stalled.owner),
    latestClaimVersion(),
  ]);
  return held?.version != null && latest?.version != null && latest.version > held.version;
}
