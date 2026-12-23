import { and, asc, eq, sql } from "drizzle-orm";
import type { DispositionKind, ReadChange, ToolError } from "./business-package.ts";
import type { ExecutionQueries } from "./db/database.ts";
import { tasks, timelineEvents } from "./db/schema.ts";
import type { HandoffInfo } from "./handoff.ts";
import type { LeaseEventKind } from "./lease-events.ts";
import type { ModelToolCall } from "./model.ts";
import type { RecheckedRead } from "./recheck.ts";
import type { StepStatus } from "./step-log.ts";
import { notifyTask } from "./task-notifications.ts";
import type { WriteIntentState } from "./write-intents.ts";

interface StepEntry {
  seq: number;
  turn: number;
  status: StepStatus;
  attempt: number;
}

export type TimelineEntry =
  | (StepEntry & { kind: "model_step"; content: string | null; toolCalls: ModelToolCall[] })
  | (StepEntry & { kind: "tool_step"; tool: string; arguments: string; output: unknown })
  | {
      kind: "write_intent";
      turn: number;
      operationId: string;
      tool: string;
      operation: string;
      from: WriteIntentState | null;
      to: WriteIntentState;
      parameters: unknown;
      deadline: string | null;
      result: unknown;
      error: ToolError | null;
    }
  | { kind: "lease"; turn: number; version: number; event: LeaseEventKind; owner: string }
  | {
      kind: "recheck";
      version: number;
      turn: number;
      afterSeq: number;
      reads: RecheckedRead[];
      changes: ReadChange[];
      disposition: DispositionKind;
      reason: ToolError | null;
    }
  | { kind: "handoff"; turn: number; info: HandoffInfo; summary: string };

export type TimelineEventKind = TimelineEntry["kind"];

export type TimelineEvent = TimelineEntry & { id: number; taskId: string; at: Date };

export async function recordTimelineEvent(
  db: ExecutionQueries,
  taskId: string,
  entry: TimelineEntry,
): Promise<void> {
  const [recorded] = await db
    .insert(timelineEvents)
    .values({ taskId, entry })
    .returning({ id: timelineEvents.id });
  if (recorded === undefined) {
    throw new Error(`Timeline event of task ${taskId} insert returned no row`);
  }
  await notifyTask(db, { kind: "timeline", taskId, id: recorded.id });
}

type TaskTurnEntry = Extract<TimelineEntry, { kind: "write_intent" | "lease" | "handoff" }>;

type WithoutTurn<Entry> = Entry extends unknown ? Omit<Entry, "turn"> : never;

export async function recordTimelineEventAtTaskTurn(
  db: ExecutionQueries,
  taskId: string,
  entry: WithoutTurn<TaskTurnEntry>,
): Promise<void> {
  const [task] = await db.select({ turn: tasks.turn }).from(tasks).where(eq(tasks.id, taskId));
  if (task === undefined) {
    throw new Error(`Task ${taskId} of a timeline event does not exist`);
  }
  await recordTimelineEvent(db, taskId, { ...entry, turn: task.turn });
}

function eventOf(row: typeof timelineEvents.$inferSelect): TimelineEvent {
  return { ...row.entry, id: row.id, taskId: row.taskId, at: row.at };
}

export async function listTimeline(db: ExecutionQueries, taskId: string): Promise<TimelineEvent[]> {
  const rows = await db
    .select()
    .from(timelineEvents)
    .where(eq(timelineEvents.taskId, taskId))
    .orderBy(sql`date_trunc('milliseconds', ${timelineEvents.at})`, asc(timelineEvents.id));
  return rows.map(eventOf);
}

export async function turnsWritesTookEffectIn(
  db: ExecutionQueries,
  taskId: string,
): Promise<Map<string, number>> {
  const rows = await db
    .select({ entry: timelineEvents.entry })
    .from(timelineEvents)
    .where(
      and(
        eq(timelineEvents.taskId, taskId),
        sql`${timelineEvents.entry}->>'kind' = 'write_intent'`,
        sql`${timelineEvents.entry}->>'to' IN ('CONFIRMED', 'VERIFIED_DONE')`,
      ),
    );
  return new Map(
    rows.flatMap(({ entry }) =>
      entry.kind === "write_intent" ? [[entry.operationId, entry.turn] as const] : [],
    ),
  );
}

export async function getTimelineEvent(
  db: ExecutionQueries,
  key: { taskId: string; id: number },
): Promise<TimelineEvent | undefined> {
  const [row] = await db
    .select()
    .from(timelineEvents)
    .where(and(eq(timelineEvents.taskId, key.taskId), eq(timelineEvents.id, key.id)));
  return row === undefined ? undefined : eventOf(row);
}
