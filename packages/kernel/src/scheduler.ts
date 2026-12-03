import { type LogicalClock, logicalTime } from "@reckon/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { ExecutionDb, ExecutionTx } from "./db/database.ts";
import { runs, tasks } from "./db/schema.ts";
import { runConfigSchema } from "./runs.ts";
import { createSweeper, type Sweeper } from "./sweeper.ts";
import type { TaskState } from "./tasks.ts";

// The task API's scheduler: it wakes tasks waiting for an external service when their next probe
// is due, and closes tasks their customer has left idle. Both in each task's business time, the
// logical clock of its run (ADR 0002). It only moves tasks between states: an executor claiming a
// woken task recovers it and tries the service again, or hands it off past the longest wait.

export interface SchedulerOptions {
  db: ExecutionDb;
  // Pause between the end of one sweep and the start of the next.
  scanIntervalMs?: number;
  // For tasks outside any run; a run's tasks follow the run's own (逻辑时间 24 小时 by default).
  idleTimeoutMs?: number;
  // The real time each task's logical clock is read at; the wall clock by default.
  now?: () => Date;
  // A failed sweep is reported here and simply tried again on the next one.
  onError?: (error: unknown) => void;
}

export type Scheduler = Sweeper;

export function createScheduler(options: SchedulerOptions): Scheduler {
  const sweepOptions = {
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
  };
  return createSweeper(
    async () => {
      await wakeDueTasks(options.db, sweepOptions);
      await closeIdleTasks(options.db, sweepOptions);
    },
    options.scanIntervalMs ?? 1000,
    options.onError,
  );
}

export interface SweepOptions {
  now?: () => Date;
  idleTimeoutMs?: number;
}

const defaultIdleTimeoutMs = runConfigSchema.shape.idleTimeoutMs.parse(undefined);

interface ScheduledTask {
  id: string;
  clock: LogicalClock | undefined;
  idleTimeoutMs: number;
  nextProbeAt: Date | null;
  updatedAt: Date;
}

// The tasks in `state` no one else holds right now, each with its run's clock and idle timeout,
// locked until the end of the transaction.
async function lockTasksIn(
  tx: ExecutionTx,
  state: TaskState,
  idleTimeoutMs: number,
): Promise<ScheduledTask[]> {
  const rows = await tx
    .select({
      id: tasks.id,
      nextProbeAt: tasks.nextProbeAt,
      updatedAt: tasks.updatedAt,
      config: runs.config,
    })
    .from(tasks)
    .leftJoin(runs, eq(runs.id, tasks.runId))
    .where(eq(tasks.state, state))
    .for("update", { of: tasks, skipLocked: true });
  return rows.map(({ config, ...task }) => {
    const run = config === null ? undefined : runConfigSchema.parse(config);
    return {
      ...task,
      clock: run?.clock,
      idleTimeoutMs: run?.idleTimeoutMs ?? idleTimeoutMs,
    };
  });
}

// One sweep: every WAITING_EXTERNAL task whose next probe is due by its business clock goes back
// to READY for an executor to try the service again. Returns their IDs.
export async function wakeDueTasks(db: ExecutionDb, options: SweepOptions = {}): Promise<string[]> {
  const now = options.now ?? (() => new Date());
  return db.transaction(async (tx) => {
    const waiting = await lockTasksIn(tx, "WAITING_EXTERNAL", defaultIdleTimeoutMs);
    const due = waiting
      .filter(
        (task) =>
          task.nextProbeAt !== null &&
          task.nextProbeAt.getTime() <= logicalTime(task.clock, now()).getTime(),
      )
      .map((task) => task.id);
    if (due.length > 0) {
      await tx
        .update(tasks)
        .set({ state: "READY", nextProbeAt: null, updatedAt: sql`now()` })
        .where(and(inArray(tasks.id, due), eq(tasks.state, "WAITING_EXTERNAL")));
    }
    return due;
  });
}

// One sweep: every WAITING_USER task whose customer has said nothing for its idle timeout, in
// business time since it began waiting for them, is closed (闲置超时). Returns their IDs.
export async function closeIdleTasks(
  db: ExecutionDb,
  options: SweepOptions = {},
): Promise<string[]> {
  const now = options.now ?? (() => new Date());
  return db.transaction(async (tx) => {
    const waiting = await lockTasksIn(
      tx,
      "WAITING_USER",
      options.idleTimeoutMs ?? defaultIdleTimeoutMs,
    );
    // updatedAt is when the task began waiting for the customer, by the database clock: on the
    // same host as this process, so the logical clock reads it as it reads this process's time.
    const idle = waiting
      .filter(
        (task) =>
          logicalTime(task.clock, now()).getTime() -
            logicalTime(task.clock, task.updatedAt).getTime() >=
          task.idleTimeoutMs,
      )
      .map((task) => task.id);
    if (idle.length > 0) {
      await tx
        .update(tasks)
        .set({ state: "CLOSED", updatedAt: sql`now()` })
        .where(and(inArray(tasks.id, idle), eq(tasks.state, "WAITING_USER")));
    }
    return idle;
  });
}
