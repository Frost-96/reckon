import { connectExecutionDb, createScheduler, createWatchdog } from "@reckon/kernel";
import Fastify, { type FastifyInstance } from "fastify";
import type pg from "pg";
import { type DemoControlOptions, registerDemoRoutes } from "./demo.ts";
import { registerExperimentRoutes } from "./experiments.ts";
import { createTaskEventHub, registerTaskEventRoutes } from "./task-events.ts";
import { ApiError, registerTaskRoutes } from "./tasks.ts";

export interface AppOptions {
  watchdogScanIntervalMs?: number;
  schedulerScanIntervalMs?: number;
  demoControls?: DemoControlOptions;
}

export function buildApp(pool: pg.Pool, options: AppOptions = {}): FastifyInstance {
  const app = Fastify();
  const db = connectExecutionDb(pool);

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ApiError) {
      return reply
        .code(error.statusCode)
        .send({ error: { code: error.code, message: error.message } });
    }
    throw error;
  });

  app.get("/health", async (_request, reply) => {
    try {
      await pool.query("select 1");
      return { status: "ok" };
    } catch {
      return reply.code(503).send({ status: "unavailable" });
    }
  });

  registerTaskRoutes(app, db);
  registerExperimentRoutes(app, db);
  if (options.demoControls !== undefined) {
    registerDemoRoutes(app, db, options.demoControls);
  }

  const hub = createTaskEventHub(pool, db, (error) => console.error(error));
  registerTaskEventRoutes(app, db, hub);
  app.addHook("preClose", async () => hub.close());

  const { watchdogScanIntervalMs } = options;
  const watchdog = createWatchdog({
    db,
    ...(watchdogScanIntervalMs === undefined ? {} : { scanIntervalMs: watchdogScanIntervalMs }),
  });
  const { schedulerScanIntervalMs } = options;
  const scheduler = createScheduler({
    db,
    ...(schedulerScanIntervalMs === undefined ? {} : { scanIntervalMs: schedulerScanIntervalMs }),
  });
  app.addHook("onReady", async () => {
    watchdog.start();
    scheduler.start();
  });
  app.addHook("onClose", async () => {
    await watchdog.stop();
    await scheduler.stop();
  });

  return app;
}
