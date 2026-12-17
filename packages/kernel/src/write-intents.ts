import { and, asc, eq, sql } from "drizzle-orm";
import type { ToolError } from "./business-package.ts";
import type { ExecutionQueries } from "./db/database.ts";
import { type writeIntentStates, writeIntents } from "./db/schema.ts";
import { recordTimelineEventAtTaskTurn } from "./timeline.ts";

export type WriteIntentState = (typeof writeIntentStates)[number];

export interface WriteIntent {
  operationId: string;
  taskId: string;
  tool: string;
  operation: string;
  state: WriteIntentState;
  parameters: unknown;
  deadline: Date | null;
  result: unknown;
  error: ToolError | null;
  createdAt: Date;
  updatedAt: Date;
}

export type UnknownOutcomeState = "SENT" | "UNKNOWN";

export function hasUnknownOutcome(
  intent: WriteIntent,
): intent is WriteIntent & { state: UnknownOutcomeState } {
  return intent.state === "SENT" || intent.state === "UNKNOWN";
}

export function tookEffect(state: WriteIntentState): boolean | null {
  switch (state) {
    case "CONFIRMED":
    case "VERIFIED_DONE":
      return true;
    case "PREPARED":
    case "VERIFIED_ABSENT":
    case "REJECTED":
    case "CANCELLED":
      return false;
    case "SENT":
    case "UNKNOWN":
    case "HANDOFF":
      return null;
  }
}

export type WriteIntentTransition =
  | { from: "PREPARED"; to: "SENT"; deadline: Date }
  | { from: "SENT"; to: "CONFIRMED"; result: unknown }
  | { from: "SENT"; to: "REJECTED"; error: ToolError }
  | { from: "SENT"; to: "PREPARED"; deadline: null }
  | { from: "SENT"; to: "UNKNOWN" }
  | { from: UnknownOutcomeState; to: "VERIFIED_DONE"; result: unknown }
  | { from: UnknownOutcomeState; to: "VERIFIED_ABSENT" }
  | { from: UnknownOutcomeState; to: "HANDOFF"; error: ToolError }
  | { from: "VERIFIED_ABSENT"; to: "PREPARED"; parameters: unknown }
  | { from: UnknownOutcomeState; to: "SENT"; deadline: Date; parameters: unknown }
  | { from: "PREPARED" | "VERIFIED_ABSENT" | UnknownOutcomeState; to: "CANCELLED" };

export async function prepareWriteIntent(
  db: ExecutionQueries,
  intent: Pick<WriteIntent, "operationId" | "taskId" | "tool" | "operation" | "parameters">,
): Promise<WriteIntent> {
  const [prepared] = await db
    .insert(writeIntents)
    .values({ ...intent, state: "PREPARED" })
    .returning();
  if (prepared === undefined) {
    throw new Error(`Write intent ${intent.operationId} insert returned no row`);
  }
  await recordChange(db, null, prepared);
  return prepared;
}

export type WriteIntentKey = Pick<WriteIntent, "taskId" | "operationId">;

function keyed({ taskId, operationId }: WriteIntentKey) {
  return and(eq(writeIntents.taskId, taskId), eq(writeIntents.operationId, operationId));
}

export async function transitionWriteIntent(
  db: ExecutionQueries,
  key: WriteIntentKey,
  transition: WriteIntentTransition,
): Promise<WriteIntent> {
  const { from, to, ...changes } = transition;
  const [moved] = await db
    .update(writeIntents)
    .set({ ...changes, state: to, updatedAt: sql`now()` })
    .where(and(keyed(key), eq(writeIntents.state, from)))
    .returning();
  if (moved === undefined) {
    throw new Error(`Write intent ${key.operationId} is not ${from}; cannot move it to ${to}`);
  }
  await recordChange(db, from, moved);
  return moved;
}

async function recordChange(
  db: ExecutionQueries,
  from: WriteIntentState | null,
  intent: WriteIntent,
): Promise<void> {
  const { operationId, taskId, tool, operation, state, parameters, deadline, result, error } =
    intent;
  await recordTimelineEventAtTaskTurn(db, taskId, {
    kind: "write_intent",
    operationId,
    tool,
    operation,
    from,
    to: state,
    parameters,
    deadline: deadline?.toISOString() ?? null,
    result,
    error,
  });
}

export async function replacePreparedParameters(
  db: ExecutionQueries,
  key: WriteIntentKey,
  parameters: unknown,
): Promise<WriteIntent> {
  const [replaced] = await db
    .update(writeIntents)
    .set({ parameters, updatedAt: sql`now()` })
    .where(and(keyed(key), eq(writeIntents.state, "PREPARED")))
    .returning();
  if (replaced === undefined) {
    throw new Error(`Write intent ${key.operationId} is no longer PREPARED; its parameters stay`);
  }
  await recordChange(db, "PREPARED", replaced);
  return replaced;
}

export async function listWriteIntents(
  db: ExecutionQueries,
  taskId: string,
): Promise<WriteIntent[]> {
  return db
    .select()
    .from(writeIntents)
    .where(eq(writeIntents.taskId, taskId))
    .orderBy(asc(writeIntents.createdAt), asc(writeIntents.operationId));
}
