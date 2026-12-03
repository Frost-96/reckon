import { and, asc, eq, sql } from "drizzle-orm";
import type { ToolError } from "./business-package.ts";
import type { ExecutionQueries } from "./db/database.ts";
import { type writeIntentStates, writeIntents } from "./db/schema.ts";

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
  // The business rejection once REJECTED; why it was handed off once HANDOFF.
  error: ToolError | null;
  createdAt: Date;
  updatedAt: Date;
}

// The state machine's transitions implemented so far, each with what it records.
export type WriteIntentTransition =
  // Persisted before the request goes out, with the deadline the request carries.
  | { from: "PREPARED"; to: "SENT"; deadline: Date }
  | { from: "SENT"; to: "CONFIRMED"; result: unknown }
  | { from: "SENT"; to: "REJECTED"; error: ToolError }
  // Turned away before being handled (503), so certainly not committed; resent after a backoff
  // with a new deadline.
  | { from: "SENT"; to: "PREPARED"; deadline: null }
  // The response was lost or did not come in time.
  | { from: "SENT"; to: "UNKNOWN" }
  // Verification, only once the deadline and the margin have passed.
  | { from: "SENT" | "UNKNOWN"; to: "VERIFIED_DONE"; result: unknown }
  | { from: "SENT" | "UNKNOWN"; to: "VERIFIED_ABSENT" }
  | { from: "SENT" | "UNKNOWN"; to: "HANDOFF"; error: ToolError }
  // Sent again under its original operation ID, with the newly confirmed parameters if any.
  | { from: "VERIFIED_ABSENT"; to: "PREPARED"; parameters: unknown }
  // Sent again with a fresh deadline without knowing whether the last send took effect: only the
  // no_verify ablation does this.
  | { from: "SENT" | "UNKNOWN"; to: "SENT"; deadline: Date; parameters: unknown }
  // Disposition stop: a write not known to be in effect is never sent (again). SENT and UNKNOWN
  // reach a recheck only under no_verify, which leaves them unverified; one the business package
  // saw in effect (by its client ref) makes the disposition a handoff instead.
  | { from: "PREPARED" | "VERIFIED_ABSENT" | "SENT" | "UNKNOWN"; to: "CANCELLED" };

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
  return prepared;
}

export async function transitionWriteIntent(
  db: ExecutionQueries,
  operationId: string,
  transition: WriteIntentTransition,
): Promise<WriteIntent> {
  const { from, to, ...changes } = transition;
  const [moved] = await db
    .update(writeIntents)
    .set({ ...changes, state: to, updatedAt: sql`now()` })
    .where(and(eq(writeIntents.operationId, operationId), eq(writeIntents.state, from)))
    .returning();
  if (moved === undefined) {
    throw new Error(`Write intent ${operationId} is not ${from}; cannot move it to ${to}`);
  }
  return moved;
}

export async function replacePreparedParameters(
  db: ExecutionQueries,
  operationId: string,
  parameters: unknown,
): Promise<WriteIntent> {
  const [replaced] = await db
    .update(writeIntents)
    .set({ parameters, updatedAt: sql`now()` })
    .where(and(eq(writeIntents.operationId, operationId), eq(writeIntents.state, "PREPARED")))
    .returning();
  if (replaced === undefined) {
    throw new Error(`Write intent ${operationId} is no longer PREPARED; its parameters stay`);
  }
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
