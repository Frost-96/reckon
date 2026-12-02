import { canonicalHash } from "@reckon/shared";
import { and, asc, desc, eq, ne, sql } from "drizzle-orm";
import type { ExecutionQueries } from "./db/database.ts";
import { confirmations } from "./db/schema.ts";

export type Confirmation = typeof confirmations.$inferSelect;

// Binds a confirmation to the write tool and its normalized parameters.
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

// The confirmation the customer gave and nothing has invalidated since, if any. A new request
// invalidates the earlier ones, so there is at most one.
export async function customerConfirmation(
  db: ExecutionQueries,
  taskId: string,
): Promise<Confirmation | undefined> {
  const [confirmed] = await db
    .select()
    .from(confirmations)
    .where(and(eq(confirmations.taskId, taskId), eq(confirmations.status, "CONFIRMED")))
    .orderBy(desc(confirmations.seq))
    .limit(1);
  return confirmed;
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

// Undefined unless `seq` names a request still waiting for the customer.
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

// Every confirmation of the task, given or still requested, stops counting: nothing is written
// until the customer confirms again.
export async function invalidateConfirmations(db: ExecutionQueries, taskId: string): Promise<void> {
  await db
    .update(confirmations)
    .set({ status: "INVALIDATED", updatedAt: sql`now()` })
    .where(and(eq(confirmations.taskId, taskId), ne(confirmations.status, "INVALIDATED")));
}

// A new request invalidates the task's earlier ones, so only the latest can be confirmed.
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
