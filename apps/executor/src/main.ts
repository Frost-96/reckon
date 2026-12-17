import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { createAftersalesPackage } from "@reckon/aftersales";
import {
  apiKeyVariable,
  connectExecutionDb,
  createExecutor,
  faultPlanOfRun,
  modelOfRun,
  recordExecutorStart,
} from "@reckon/kernel";
import { requireEnv } from "@reckon/shared";
import pg from "pg";
import { createHealthServer } from "./health.ts";
import { stallUntilTakenOver } from "./stall.ts";

const pool = new pg.Pool({ connectionString: requireEnv("EXECUTION_DATABASE_URL") });
const db = connectExecutionDb(pool);
const server = createHealthServer(pool);
const host = hostname();
const owner = `${host}-${randomUUID().slice(0, 8)}`;
await recordExecutorStart(db, { owner, host });

function killSelf(): Promise<never> {
  process.kill(process.pid, "SIGKILL");
  return new Promise<never>(() => {});
}

const executor = createExecutor({
  db,
  owner,
  businessPackage: createAftersalesPackage({
    businessServiceUrl: requireEnv("BUSINESS_SERVICE_URL"),
  }),
  model: modelOfRun(db, { apiKey: process.env[apiKeyVariable] }),
  onFaultPoint: faultPlanOfRun({
    db,
    owner,
    fire: (point, fault) =>
      fault.effect === "stall" ? stallUntilTakenOver(point.taskId, owner) : killSelf(),
  }),
});

server.listen(Number(requireEnv("PORT")), "0.0.0.0");
executor.start();
const realModel = process.env[apiKeyVariable] ? "can" : `cannot (no ${apiKeyVariable})`;
console.log(`Executor ${owner} started; it ${realModel} serve real model runs`);

async function shutdown(): Promise<void> {
  await executor.stop();
  await new Promise((resolve) => server.close(resolve));
  await pool.end();
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
