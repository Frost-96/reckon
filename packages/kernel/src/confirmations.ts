import { canonicalHash } from "@reckon/shared";
import { and, asc, desc, eq, ne, sql } from "drizzle-orm";
import type { ExecutionQueries } from "./db/database.ts";
import { confirmations } from "./db/schema.ts";

export type Confirmation = typeof confirmations.$inferSelect;

function confirmationHash(tool: string, parameters: unknown): string {
  return canonicalHash({ tool, parameters });
}

export async function listConfirmations(
  db: ExecutionQueries,
  taskId: string,
): Promise<Confirmation[]> {
  return db
    .select()
    .from(confirmations)
    .where(eq(confirmations.taskId, taskId))
    .orderBy(asc(confirmations.seq));
}

export function customerConfirmation(
  db: ExecutionQueries,
  taskId: string,
): Promise<Confirmation | undefined> {
  return latestConfirmation(db, taskId, "CONFIRMED");
}

export function unansweredConfirmation(
  db: ExecutionQueries,
  taskId: string,
): Promise<Confirmation | undefined> {
  return latestConfirmation(db, taskId, "REQUESTED");
}

async function latestConfirmation(
  db: ExecutionQueries,
  taskId: string,
  status: Confirmation["status"],
): Promise<Confirmation | undefined> {
  const [latest] = await db
    .select()
    .from(confirmations)
    .where(and(eq(confirmations.taskId, taskId), eq(confirmations.status, status)))
    .orderBy(desc(confirmations.seq))
    .limit(1);
  return latest;
}

export async function hasValidConfirmation(
  db: ExecutionQueries,
  taskId: string,
  tool: string,
  parameters: unknown,
): Promise<boolean> {
  const [confirmed] = await db
    .select({ seq: confirmations.seq })
    .from(confirmations)
    .where(
      and(
        eq(confirmations.taskId, taskId),
        eq(confirmations.status, "CONFIRMED"),
        eq(confirmations.parametersHash, confirmationHash(tool, parameters)),
      ),
    );
  return confirmed !== undefined;
}

export async function confirmByCustomer(
  db: ExecutionQueries,
  taskId: string,
  seq: number,
): Promise<{ tool: string; parameters: unknown } | undefined> {
  const [confirmed] = await db
    .update(confirmations)
    .set({ status: "CONFIRMED", updatedAt: sql`now()` })
    .where(
      and(
        eq(confirmations.taskId, taskId),
        eq(confirmations.seq, seq),
        eq(confirmations.status, "REQUESTED"),
      ),
    )
    .returning({ tool: confirmations.tool, parameters: confirmations.parameters });
  return confirmed;
}

export async function invalidateConfirmations(db: ExecutionQueries, taskId: string): Promise<void> {
  await db
    .update(confirmations)
    .set({ status: "INVALIDATED", updatedAt: sql`now()` })
    .where(and(eq(confirmations.taskId, taskId), ne(confirmations.status, "INVALIDATED")));
}

export async function recordConfirmationRequest(
  db: ExecutionQueries,
  request: { taskId: string; seq: number; tool: string; parameters: unknown },
): Promise<void> {
  await invalidateConfirmations(db, request.taskId);
  await db.insert(confirmations).values({
    ...request,
    parametersHash: confirmationHash(request.tool, request.parameters),
    status: "REQUESTED",
  });
}
