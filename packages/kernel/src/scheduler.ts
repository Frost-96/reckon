import { logicalTime } from "@reckon/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { ExecutionDb, ExecutionTx } from "./db/database.ts";
import { runs, tasks } from "./db/schema.ts";
import { type RunConfig, runConfigSchema } from "./runs.ts";
import { createSweeper, type Sweeper } from "./sweeper.ts";
import type { TaskState } from "./tasks.ts";

export interface SchedulerOptions {
  db: ExecutionDb;
  scanIntervalMs?: number;
  idleTimeoutMs?: number;
  now?: () => Date;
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
  nextProbeAt: Date | null;
  updatedAt: Date;
  run: RunConfig | undefined;
}

async function lockTasksIn(tx: ExecutionTx, state: TaskState): Promise<ScheduledTask[]> {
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
  return rows.map(({ config, ...task }) => ({
    ...task,
    run: config === null ? undefined : runConfigSchema.parse(config),
  }));
}

export async function wakeDueTasks(db: ExecutionDb, options: SweepOptions = {}): Promise<string[]> {
  const now = options.now ?? (() => new Date());
  return db.transaction(async (tx) => {
    const due = (await lockTasksIn(tx, "WAITING_EXTERNAL"))
      .filter(
        ({ nextProbeAt, run }) =>
          nextProbeAt !== null && nextProbeAt.getTime() <= logicalTime(run?.clock, now()).getTime(),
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

export async function closeIdleTasks(
  db: ExecutionDb,
  options: SweepOptions = {},
): Promise<string[]> {
  const now = options.now ?? (() => new Date());
  const idleTimeoutMs = options.idleTimeoutMs ?? defaultIdleTimeoutMs;
  return db.transaction(async (tx) => {
    const idle = (await lockTasksIn(tx, "WAITING_USER"))
      .filter(
        ({ updatedAt, run }) =>
          logicalTime(run?.clock, now()).getTime() - logicalTime(run?.clock, updatedAt).getTime() >=
          (run?.idleTimeoutMs ?? idleTimeoutMs),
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
