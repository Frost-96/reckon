import type { AddressInfo } from "node:net";
import {
  type BusinessMockUnderTest,
  defaultFixture,
  inMinutes,
  startBusinessMock,
} from "@reckon/business-mock/test-support";
import {
  createRun,
  type FaultPoint,
  faultPlanOfRun,
  getRun,
  type PlannedFault,
  type WriteIntentState,
} from "@reckon/kernel";
import { writeIntents } from "@reckon/kernel/schema";
import { type ExecutionTestDatabase, startExecutionTestDatabase } from "@reckon/kernel/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { buildApp } from "./app.ts";

let database: ExecutionTestDatabase;
let mock: BusinessMockUnderTest;
let app: FastifyInstance;
let withoutDemo: FastifyInstance;

beforeAll(async () => {
  database = await startExecutionTestDatabase();
  mock = await startBusinessMock();
  await mock.app.listen({ host: "127.0.0.1", port: 0 });
  const businessMockUrl = `http://127.0.0.1:${(mock.app.server.address() as AddressInfo).port}`;
  app = buildApp(database.pool, { demoControls: { businessMockUrl } });
  withoutDemo = buildApp(database.pool);
});

afterAll(async () => {
  await app.close();
  await withoutDemo.close();
  await mock.close();
  await database.close();
});

beforeEach(async () => {
  await mock.reset();
});

async function call(
  target: FastifyInstance,
  method: "GET" | "POST",
  url: string,
  payload?: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await target.inject({
    method,
    url,
    ...(payload === undefined ? {} : { payload: payload as object }),
  });
  return { status: response.statusCode, body: response.body === "" ? undefined : response.json() };
}

async function taskOfRun(): Promise<{ taskId: string; runId: string }> {
  const run = await createRun(database.db, {
    scenario: "return-one-kettle",
    config: { model: { kind: "scripted", turns: [] } },
  });
  const task = await call(app, "POST", "/tasks", { customerId: "C1", runId: run.id });
  return { taskId: (task.body as { id: string }).id, runId: run.id };
}

async function firesAt(point: FaultPoint) {
  const fired: PlannedFault[] = [];
  await faultPlanOfRun({
    db: database.db,
    owner: "executor-1",
    fire: (_point, fault) => {
      fired.push(fault);
    },
  })(point);
  return fired;
}

async function mockConfig() {
  return (await mock.app.inject({ method: "GET", url: "/admin/config" })).json();
}

test("demo controls exist only where the task API was given the business mock's admin API", async () => {
  const { taskId } = await taskOfRun();

  expect((await call(withoutDemo, "GET", "/demo")).status).toBe(404);
  expect(
    (await call(withoutDemo, "POST", `/demo/tasks/${taskId}/faults`, { point: "after_prepared" }))
      .status,
  ).toBe(404);
  expect(await call(app, "GET", "/demo")).toEqual({
    status: 200,
    body: {
      faultPoints: expect.arrayContaining(["after_write_confirmed", "mid_model_stream"]),
      faultEffects: ["crash", "stall"],
    },
  });
});

test("killing the executor plans a crash in the task's run, which fires at that fault point, and marks the run as a demo", async () => {
  const { taskId, runId } = await taskOfRun();
  expect(await getRun(database.db, runId)).toMatchObject({ demo: false });

  const planned = await call(app, "POST", `/demo/tasks/${taskId}/faults`, {
    point: "after_write_confirmed",
    target: "create_aftersales",
  });

  expect(planned).toEqual({
    status: 201,
    body: { faultPlan: [{ point: "after_write_confirmed", target: "create_aftersales" }] },
  });
  expect(await getRun(database.db, runId)).toMatchObject({ demo: true });
  const writeOfTask = { operationId: "op-1", taskId };
  expect(
    await firesAt({
      name: "after_write_confirmed",
      operation: "create_return_shipment",
      ...writeOfTask,
    }),
  ).toEqual([]);
  expect(
    await firesAt({
      name: "after_write_confirmed",
      operation: "create_aftersales",
      ...writeOfTask,
    }),
  ).toEqual([{ point: "after_write_confirmed", target: "create_aftersales" }]);
});

test("a stall planned on the task's run fires at its fault point with the stall effect", async () => {
  const { taskId } = await taskOfRun();

  expect(
    await call(app, "POST", `/demo/tasks/${taskId}/faults`, {
      point: "after_sent",
      effect: "stall",
    }),
  ).toMatchObject({ status: 201 });

  expect(
    await firesAt({ name: "after_sent", operation: "create_aftersales", operationId: "x", taskId }),
  ).toEqual([{ point: "after_sent", effect: "stall" }]);
});

test("a fault point already planned in the run is refused, since it fires only once per run", async () => {
  const { taskId } = await taskOfRun();
  await call(app, "POST", `/demo/tasks/${taskId}/faults`, { point: "mid_model_stream" });

  expect(
    await call(app, "POST", `/demo/tasks/${taskId}/faults`, {
      point: "mid_model_stream",
      effect: "stall",
    }),
  ).toMatchObject({ status: 409, body: { error: { code: "FAULT_ALREADY_PLANNED" } } });
});

test("faults cannot be planned for a task without a run, for a missing task, or at an unknown fault point", async () => {
  const bare = (await call(app, "POST", "/tasks", { customerId: "C1" })).body as { id: string };
  const { taskId } = await taskOfRun();

  expect(
    await call(app, "POST", `/demo/tasks/${bare.id}/faults`, { point: "after_prepared" }),
  ).toMatchObject({ status: 409, body: { error: { code: "TASK_HAS_NO_RUN" } } });
  expect(
    await call(app, "POST", `/demo/tasks/${crypto.randomUUID()}/faults`, {
      point: "after_prepared",
    }),
  ).toMatchObject({ status: 404, body: { error: { code: "TASK_NOT_FOUND" } } });
  expect(
    await call(app, "POST", `/demo/tasks/${taskId}/faults`, { point: "nowhere" }),
  ).toMatchObject({ status: 400, body: { error: { code: "INVALID_REQUEST" } } });
});

test("dropping write responses sets the business mock to drop the connection after committing each named write, and marks the run as a demo", async () => {
  const { taskId, runId } = await taskOfRun();

  expect(
    await call(app, "POST", `/demo/tasks/${taskId}/dropped-write-responses`, {
      endpoint: "create_aftersales",
    }),
  ).toEqual({ status: 204, body: undefined });
  expect(
    await call(app, "POST", `/demo/tasks/${taskId}/dropped-write-responses`, {
      endpoint: "create_return_shipment",
    }),
  ).toEqual({ status: 204, body: undefined });

  expect(await mockConfig()).toMatchObject({
    dropConnectionAfterCommit: ["create_aftersales", "create_return_shipment"],
  });
  expect(await getRun(database.db, runId)).toMatchObject({ demo: true });
});

test("changing business state goes through the business mock's admin API and marks the run as a demo", async () => {
  const { taskId, runId } = await taskOfRun();

  expect(
    await call(app, "POST", `/demo/tasks/${taskId}/business-changes`, {
      changes: [{ kind: "return_fee", returnFeeCents: 1200 }],
    }),
  ).toEqual({ status: 204, body: undefined });

  const rules = await mock.app.inject({
    method: "GET",
    url: "/customers/C1/orders/O1/aftersales-rules",
  });
  expect(rules.json()).toMatchObject({ returnFeeCents: 1200 });
  expect(await getRun(database.db, runId)).toMatchObject({ demo: true });
});

test("the business mock's refusal comes back as it was given", async () => {
  const { taskId } = await taskOfRun();

  expect(
    await call(app, "POST", `/demo/tasks/${taskId}/business-changes`, {
      changes: [{ kind: "order_refunded", orderId: "O404" }],
    }),
  ).toMatchObject({ status: 409, body: { error: { code: "BUSINESS_CHANGE_REFUSED" } } });
  expect(
    await call(app, "POST", `/demo/tasks/${taskId}/dropped-write-responses`, {
      endpoint: "create_refund",
    }),
  ).toMatchObject({ status: 400 });
});

async function writeToMock(url: string, clientRef: string, payload: Record<string, unknown>) {
  const response = await mock.app.inject({
    method: "POST",
    url,
    headers: { "idempotency-key": clientRef },
    payload: { customerId: "C1", clientRef, deadline: inMinutes(5), ...payload },
  });
  return response.json().id as string;
}

async function intendWrites(
  taskId: string,
  intents: Array<{ operationId: string; operation: string; state: WriteIntentState }>,
) {
  for (const intent of intents) {
    await database.db
      .insert(writeIntents)
      .values({ ...intent, taskId, tool: "submit_return", parameters: {} });
  }
}

test("the business records of the task's customer come with which of them the task wrote and whether each write intent agrees with them, even while the business mock is unavailable", async () => {
  await mock.reset("seed-1", {
    ...defaultFixture(),
    aftersales: [
      {
        id: "AS-SEED",
        orderId: "O1",
        lineId: "L2",
        quantity: 1,
        reason: "Earlier return",
        status: "closed",
      },
    ],
  });
  const { taskId, runId } = await taskOfRun();
  await intendWrites(taskId, [
    { operationId: "op-create", operation: "create_aftersales", state: "VERIFIED_DONE" },
    { operationId: "op-ship", operation: "create_return_shipment", state: "CONFIRMED" },
    { operationId: "op-lost", operation: "create_aftersales", state: "CONFIRMED" },
    { operationId: "op-pending", operation: "create_aftersales", state: "UNKNOWN" },
  ]);
  const aftersalesId = await writeToMock("/aftersales", "op-create", {
    orderId: "O1",
    lineId: "L1",
    quantity: 1,
    reason: "Arrived broken",
    returnFeeCents: 800,
  });
  const shipmentId = await writeToMock(
    `/aftersales/${aftersalesId}/return-shipments`,
    "op-ship",
    {},
  );
  await mock.app.inject({
    method: "POST",
    url: "/admin/business-changes",
    payload: {
      changes: [
        { kind: "other_application", id: "AS-OTHER", orderId: "O1", lineId: "L2", quantity: 1 },
      ],
    },
  });
  await mock.configure({ unavailability: { scope: "all", durationMs: 60_000 } });

  const business = await call(app, "GET", `/demo/tasks/${taskId}/business`);

  expect(business).toMatchObject({
    status: 200,
    body: {
      customerId: "C1",
      aftersales: [
        { id: "AS-SEED", clientRef: null, own: false, returnShipment: null },
        {
          id: aftersalesId,
          orderId: "O1",
          lineId: "L1",
          quantity: 1,
          status: "in_progress",
          returnFeeCents: 800,
          clientRef: "op-create",
          own: true,
          returnShipment: { id: shipmentId, aftersalesId, clientRef: "op-ship", own: true },
        },
        { id: "AS-OTHER", clientRef: null, own: false, returnShipment: null },
      ],
      intents: [
        {
          operationId: "op-create",
          tool: "submit_return",
          operation: "create_aftersales",
          state: "VERIFIED_DONE",
          consistency: "consistent",
        },
        { operationId: "op-ship", state: "CONFIRMED", consistency: "consistent" },
        { operationId: "op-lost", state: "CONFIRMED", consistency: "inconsistent" },
        { operationId: "op-pending", state: "UNKNOWN", consistency: "pending" },
      ],
    },
  });
  expect(await getRun(database.db, runId)).toMatchObject({ demo: false });
});

test("business records are read only for a task of a run, and only where demo controls exist", async () => {
  const bare = (await call(app, "POST", "/tasks", { customerId: "C1" })).body as { id: string };
  const { taskId } = await taskOfRun();

  expect(await call(app, "GET", `/demo/tasks/${bare.id}/business`)).toMatchObject({
    status: 409,
    body: { error: { code: "TASK_HAS_NO_RUN" } },
  });
  expect(await call(app, "GET", `/demo/tasks/${crypto.randomUUID()}/business`)).toMatchObject({
    status: 404,
    body: { error: { code: "TASK_NOT_FOUND" } },
  });
  expect((await call(withoutDemo, "GET", `/demo/tasks/${taskId}/business`)).status).toBe(404);
});
