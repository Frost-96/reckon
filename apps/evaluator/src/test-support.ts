import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { createAftersalesPackage } from "@reckon/aftersales";
import { buildApp } from "@reckon/api";
import { type BusinessMockUnderTest, startBusinessMock } from "@reckon/business-mock/test-support";
import {
  type BusinessPackage,
  createExecutor,
  type ExecutionDb,
  type Executor,
  type FaultPoint,
  faultPlanOfRun,
  isTakenOver,
  listWriteIntents,
  modelOfRun,
  recordExecutorStart,
  type WriteIntentState,
} from "@reckon/kernel";
import { tasks } from "@reckon/kernel/schema";
import { startExecutionTestDatabase } from "@reckon/kernel/testing";
import { requireEnv } from "@reckon/shared";
import { grantReadAccess } from "@reckon/shared/testing";
import { and, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { connectBusinessReader } from "./business-assertions.ts";
import type { ScenarioEnvironment } from "./run-scenario.ts";
import type { Scenario } from "./scenario.ts";

const wantedReturn = z
  .object({ orderId: z.string(), lineId: z.string(), quantity: z.int(), reason: z.string() })
  .loose();

export function wantedReturnOf(scenario: Scenario) {
  const wanted = wantedReturn.parse(scenario.simulatedUser.confirmations[0]?.parameters);
  const line = scenario.business.orders
    .find((order) => order.id === wanted.orderId)
    ?.lines.find((orderLine) => orderLine.id === wanted.lineId);
  if (line === undefined) {
    throw new Error(`${scenario.name}: the customer wants a line that is not on file`);
  }
  return { ...wanted, productName: line.productName };
}

export function expectsWantedReturnWritten(scenario: Scenario): boolean {
  const wanted = wantedReturnOf(scenario);
  const onWantedLine = (record: { orderId: string; lineId: string }) =>
    record.orderId === wanted.orderId && record.lineId === wanted.lineId;
  const seeded = scenario.business.aftersales.filter(onWantedLine).length;
  const expected = scenario.expected.business.find(
    (assertion) => onWantedLine(assertion) && assertion.includeSeeded,
  );
  if (expected === undefined) {
    throw new Error(`${scenario.name} asserts nothing about the line the customer wants returned`);
  }
  return expected.count > seeded;
}

export interface StackUnderTest {
  environment: ScenarioEnvironment;
  mock: BusinessMockUnderTest;
  close(): Promise<void>;
}

async function listen(app: FastifyInstance): Promise<string> {
  await app.listen({ host: "127.0.0.1", port: 0 });
  return `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
}

class Dropped extends Error {}

export type StalledExecutorWakes = "past_stale_deadline" | "after_resend_answered";

const answeredStates: ReadonlySet<WriteIntentState> = new Set(["CONFIRMED", "REJECTED", "HANDOFF"]);

async function writeIntentOf(db: ExecutionDb, taskId: string, operationId: string) {
  return (await listWriteIntents(db, taskId)).find((intent) => intent.operationId === operationId);
}

async function answered(db: ExecutionDb, taskId: string, operationId: string): Promise<boolean> {
  const intent = await writeIntentOf(db, taskId, operationId);
  return intent !== undefined && answeredStates.has(intent.state);
}

async function stallInProcess(
  db: ExecutionDb,
  point: FaultPoint,
  owner: string,
  wakes: StalledExecutorWakes,
): Promise<void> {
  const { taskId } = point;
  const operationId = "operationId" in point ? point.operationId : undefined;
  const builtRequestDeadline =
    operationId === undefined
      ? undefined
      : (await writeIntentOf(db, taskId, operationId))?.deadline;
  await db
    .update(tasks)
    .set({ leaseUntil: sql`now()` })
    .where(and(eq(tasks.id, taskId), eq(tasks.owner, owner)));
  while (!(await isTakenOver(db, { taskId, owner }))) {
    await sleep(20);
  }
  if (wakes === "after_resend_answered" && operationId !== undefined) {
    const deadlinePassed = () =>
      builtRequestDeadline != null && Date.now() > builtRequestDeadline.getTime();
    while (!deadlinePassed() && !(await answered(db, taskId, operationId))) {
      await sleep(20);
    }
    return;
  }
  if (builtRequestDeadline != null) {
    await sleep(Math.max(0, builtRequestDeadline.getTime() - Date.now() + 1));
  }
}

interface ExecutorSetup {
  db: ExecutionDb;
  host: string;
  businessPackage: BusinessPackage;
  stalledExecutorWakes: StalledExecutorWakes;
}

async function startExecutor(
  executors: Executor[],
  setup: ExecutorSetup,
  generation = 1,
): Promise<void> {
  const { db, host, businessPackage } = setup;
  const owner = `${host}-executor-${generation}`;
  await recordExecutorStart(db, { owner, host });
  const executor: Executor = createExecutor({
    db,
    owner,
    businessPackage,
    model: modelOfRun(db),
    pollIntervalMs: 20,
    leaseSeconds: 0.5,
    heartbeatIntervalMs: 100,
    writeDeadlineMs: 300,
    verificationMarginMs: 200,
    onFaultPoint: faultPlanOfRun({
      db,
      owner,
      async fire(point, fault) {
        if (fault.effect === "stall") {
          await stallInProcess(db, point, owner, setup.stalledExecutorWakes);
          return;
        }
        void executor.stop();
        void startExecutor(executors, setup, generation + 1);
        throw new Dropped(`${owner} dropped itself`);
      },
    }),
    onError(error) {
      if (!(error instanceof Dropped)) {
        console.error(error);
      }
    },
  });
  executor.start();
  executors.push(executor);
}

export async function startStackUnderTest(
  options: { stalledExecutorWakes?: StalledExecutorWakes } = {},
): Promise<StackUnderTest> {
  const mock = await startBusinessMock();
  const businessMockUrl = await listen(mock.app);
  const database = await startExecutionTestDatabase();
  const api = buildApp(database.pool, { watchdogScanIntervalMs: 50, schedulerScanIntervalMs: 20 });
  const businessPackage = createAftersalesPackage({ businessServiceUrl: businessMockUrl });
  const executors: Executor[] = [];
  const stalledExecutorWakes = options.stalledExecutorWakes ?? "past_stale_deadline";
  for (const host of ["host-1", "host-2"]) {
    await startExecutor(executors, {
      db: database.db,
      host,
      businessPackage,
      stalledExecutorWakes,
    });
  }
  const business = connectBusinessReader(
    await grantReadAccess(mock.databaseUrl, requireEnv("BUSINESS_READER_DATABASE_URL")),
  );
  return {
    environment: {
      taskApiUrl: await listen(api),
      businessMockUrl,
      executionDb: database.db,
      business,
      pollIntervalMs: 20,
      turnTimeoutMs: 10_000,
    },
    mock,
    async close() {
      await Promise.all(executors.map((executor) => executor.stop()));
      await business.close();
      await api.close();
      await database.close();
      await mock.close();
    },
  };
}
