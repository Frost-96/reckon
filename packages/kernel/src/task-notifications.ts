import { sql } from "drizzle-orm";
import type pg from "pg";
import { z } from "zod";
import type { ExecutionQueries } from "./db/database.ts";

const channel = "task_events";

const position = z.int().nonnegative();

const taskNotificationSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("draft"),
      taskId: z.string(),
      turn: position,
      stepSeq: position,
      attempt: position,
      retry: position,
      index: position,
      text: z.string(),
    })
    .strict(),
  z
    .object({ kind: z.literal("message"), taskId: z.string(), turn: position, seq: position })
    .strict(),
  z.object({ kind: z.literal("timeline"), taskId: z.string(), id: z.int().positive() }).strict(),
]);

export type TaskNotification = z.output<typeof taskNotificationSchema>;

export async function notifyTask(
  db: ExecutionQueries,
  notification: TaskNotification,
): Promise<void> {
  await db.execute(sql`select pg_notify(${channel}, ${JSON.stringify(notification)})`);
}

export interface TaskNotificationHandlers {
  onNotification(notification: TaskNotification): void;
  onError(error: unknown): void;
  onLost(error: unknown): void;
}

export interface TaskNotificationListener {
  stop(): Promise<void>;
}

export async function listenForTaskNotifications(
  pool: pg.Pool,
  handlers: TaskNotificationHandlers,
): Promise<TaskNotificationListener> {
  const client = await pool.connect();
  let ended = false;
  const onNotification = (message: pg.Notification) => {
    if (message.channel !== channel) {
      return;
    }
    let notification: TaskNotification;
    try {
      notification = taskNotificationSchema.parse(JSON.parse(message.payload ?? ""));
    } catch (error) {
      handlers.onError(error);
      return;
    }
    handlers.onNotification(notification);
  };
  const end = (error?: Error) => {
    ended = true;
    client.off("notification", onNotification);
    client.release(error ?? true);
  };
  const onLost = (error: Error) => {
    if (!ended) {
      end(error);
      handlers.onLost(error);
    }
  };
  client.on("notification", onNotification);
  client.on("error", onLost);
  try {
    await client.query(`LISTEN ${channel}`);
  } catch (error) {
    end(error instanceof Error ? error : new Error(String(error)));
    throw error;
  }
  return {
    async stop() {
      if (!ended) {
        end();
      }
    },
  };
}
