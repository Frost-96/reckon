import { and, asc, eq, sql } from "drizzle-orm";
import type { ConfirmationField } from "./business-package.ts";
import { confirmByCustomer } from "./confirmations.ts";
import type { ExecutionDb, ExecutionQueries } from "./db/database.ts";
import { type messageRoles, type taskStates, tasks, userVisibleMessages } from "./db/schema.ts";
import { getRun, RunNotFoundError } from "./runs.ts";
import { notifyTask } from "./task-notifications.ts";

export type TaskState = (typeof taskStates)[number];
export type Task = typeof tasks.$inferSelect;

export type MessageRole = (typeof messageRoles)[number];

export type MessagePayload =
  | { kind: "question"; slot: string; options?: string[] }
  | {
      kind: "confirmation_request";
      tool: string;
      parameters: unknown;
      fields: ConfirmationField[];
    }
  | { kind: "confirmation"; seq: number; tool: string; parameters: unknown }
  | { kind: "waiting_external" };

export interface UserVisibleMessage {
  taskId: string;
  turn: number;
  seq: number;
  role: MessageRole;
  content: string;
  payload: MessagePayload | null;
  createdAt: Date;
}

export class TaskNotFoundError extends Error {
  readonly taskId: string;

  constructor(taskId: string) {
    super(`Task ${taskId} not found`);
    this.name = "TaskNotFoundError";
    this.taskId = taskId;
  }
}

export class TaskNotWaitingForCustomerError extends Error {
  readonly taskId: string;
  readonly state: TaskState;

  constructor(taskId: string, state: TaskState) {
    super(`Task ${taskId} is ${state}, not waiting for the customer`);
    this.name = "TaskNotWaitingForCustomerError";
    this.taskId = taskId;
    this.state = state;
  }
}

export async function createTask(
  db: ExecutionDb,
  input: { customerId: string; runId?: string },
): Promise<Task> {
  if (input.runId !== undefined && (await getRun(db, input.runId)) === undefined) {
    throw new RunNotFoundError(input.runId);
  }
  const [task] = await db
    .insert(tasks)
    .values({ customerId: input.customerId, runId: input.runId ?? null, state: "WAITING_USER" })
    .returning();
  if (task === undefined) {
    throw new Error("Task insert returned no row");
  }
  return task;
}

export async function getTask(db: ExecutionQueries, taskId: string): Promise<Task | undefined> {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
  return task;
}

export class ConfirmationNotPendingError extends Error {
  readonly taskId: string;
  readonly seq: number;

  constructor(taskId: string, seq: number) {
    super(`Task ${taskId} has no confirmation request ${seq} waiting for the customer`);
    this.name = "ConfirmationNotPendingError";
    this.taskId = taskId;
    this.seq = seq;
  }
}

export interface CustomerMessageOptions {
  confirms?: number;
}

export async function postCustomerMessage(
  db: ExecutionDb,
  taskId: string,
  content: string,
  options: CustomerMessageOptions = {},
): Promise<{ turn: number }> {
  return db.transaction(async (tx) => {
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for("update");
    if (task === undefined) {
      throw new TaskNotFoundError(taskId);
    }
    if (task.state !== "WAITING_USER") {
      throw new TaskNotWaitingForCustomerError(taskId, task.state);
    }
    let payload: MessagePayload | undefined;
    if (options.confirms !== undefined) {
      const confirmed = await confirmByCustomer(tx, taskId, options.confirms);
      if (confirmed === undefined) {
        throw new ConfirmationNotPendingError(taskId, options.confirms);
      }
      payload = { kind: "confirmation", seq: options.confirms, ...confirmed };
    }
    const turn = task.turn + 1;
    await appendUserVisibleMessage(tx, {
      taskId,
      turn,
      seq: 0,
      role: "customer",
      content,
      ...(payload === undefined ? {} : { payload }),
    });
    await tx
      .update(tasks)
      .set({ state: "READY", turn, updatedAt: sql`now()` })
      .where(eq(tasks.id, taskId));
    return { turn };
  });
}

export async function closeTask(db: ExecutionDb, taskId: string): Promise<Task> {
  return db.transaction(async (tx) => {
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for("update");
    if (task === undefined) {
      throw new TaskNotFoundError(taskId);
    }
    if (task.state === "CLOSED") {
      return task;
    }
    if (task.state !== "WAITING_USER") {
      throw new TaskNotWaitingForCustomerError(taskId, task.state);
    }
    const [closed] = await tx
      .update(tasks)
      .set({ state: "CLOSED", updatedAt: sql`now()` })
      .where(eq(tasks.id, taskId))
      .returning();
    if (closed === undefined) {
      throw new Error(`Closed task ${taskId} vanished`);
    }
    return closed;
  });
}

export async function appendUserVisibleMessage(
  db: ExecutionQueries,
  message: Omit<UserVisibleMessage, "createdAt" | "payload"> & { payload?: MessagePayload },
): Promise<void> {
  const written = await db
    .insert(userVisibleMessages)
    .values(message)
    .onConflictDoNothing()
    .returning({ seq: userVisibleMessages.seq });
  if (written.length > 0) {
    const { taskId, turn, seq } = message;
    await notifyTask(db, { kind: "message", taskId, turn, seq });
  }
}

export async function listUserVisibleMessages(
  db: ExecutionQueries,
  taskId: string,
): Promise<UserVisibleMessage[]> {
  return db
    .select()
    .from(userVisibleMessages)
    .where(eq(userVisibleMessages.taskId, taskId))
    .orderBy(asc(userVisibleMessages.turn), asc(userVisibleMessages.seq));
}

export async function getUserVisibleMessage(
  db: ExecutionQueries,
  key: { taskId: string; turn: number; seq: number },
): Promise<UserVisibleMessage | undefined> {
  const [message] = await db
    .select()
    .from(userVisibleMessages)
    .where(
      and(
        eq(userVisibleMessages.taskId, key.taskId),
        eq(userVisibleMessages.turn, key.turn),
        eq(userVisibleMessages.seq, key.seq),
      ),
    );
  return message;
}
