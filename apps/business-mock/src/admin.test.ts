import { requireEnv } from "@reckon/shared";
import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";
import { buildApp } from "./app.ts";
import { type BusinessMockUnderTest, inMinutes, startBusinessMock } from "./test-support.ts";

let mock: BusinessMockUnderTest;

beforeAll(async () => {
  mock = await startBusinessMock();
});

afterAll(async () => {
  await mock.close();
});

function write(url: string, key: string, payload: Record<string, unknown>) {
  return mock.app.inject({
    method: "POST",
    url,
    headers: { "idempotency-key": key },
    payload: { customerId: "C1", clientRef: key, deadline: inMinutes(5), ...payload },
  });
}

async function submitReturn(createKey: string, shipKey: string) {
  const aftersales = await write("/aftersales", createKey, {
    orderId: "O1",
    lineId: "L1",
    quantity: 1,
    reason: "Arrived broken",
    returnFeeCents: 800,
  });
  const shipment = await write(`/aftersales/${aftersales.json().id}/return-shipments`, shipKey, {});
  return { aftersalesId: aftersales.json().id, shipmentId: shipment.json().id };
}

test("document numbers are the same on every run of a scenario", async () => {
  await mock.reset("seed-1");
  const firstRun = await submitReturn("op-create-1", "op-ship-1");

  await mock.reset("seed-1");
  const secondRun = await submitReturn("op-create-1", "op-ship-1");

  expect(secondRun).toEqual(firstRun);
  expect(firstRun.aftersalesId).toMatch(/^AS-/);
  expect(firstRun.shipmentId).toMatch(/^RS-/);
});

test("document numbers differ between scenario seeds and between operations", async () => {
  await mock.reset("seed-1");
  const seed1 = await submitReturn("op-create-1", "op-ship-1");

  await mock.reset("seed-2");
  const seed2 = await submitReturn("op-create-1", "op-ship-1");
  await mock.reset("seed-1");
  const otherOperation = await submitReturn("op-create-9", "op-ship-9");

  expect(seed2.aftersalesId).not.toBe(seed1.aftersalesId);
  expect(otherOperation.aftersalesId).not.toBe(seed1.aftersalesId);
  expect(otherOperation.shipmentId).not.toBe(seed1.shipmentId);
});

test("reset wipes earlier writes and frees their idempotency keys", async () => {
  await mock.reset("seed-1");
  await submitReturn("op-create-1", "op-ship-1");

  await mock.reset("seed-1");
  const afterReset = await mock.app.inject({ method: "GET", url: "/customers/C1/aftersales" });
  const reused = await write("/aftersales", "op-create-1", {
    orderId: "O1",
    lineId: "L1",
    quantity: 2,
    reason: "Changed my mind",
    returnFeeCents: 800,
  });

  expect(afterReset.json()).toEqual([]);
  expect(reused.statusCode).toBe(201);
});

test("reset restores the default idempotency mode and switches, with every fault mode off", async () => {
  await mock.reset("seed-1");
  await mock.configure({
    idempotencyMode: "none",
    checkFee: false,
    processingDelayMs: 250,
    dropConnectionAfterCommit: ["create_aftersales"],
    lateCommit: ["create_return_shipment"],
    unavailability: { scope: "writes", durationMs: 1_000 },
    responseDelay: { scope: "reads", delayMs: 100, durationMs: 1_000 },
  });

  await mock.reset("seed-2");
  const config = await mock.app.inject({ method: "GET", url: "/admin/config" });

  expect(config.json()).toEqual({
    scenarioSeed: "seed-2",
    idempotencyMode: "key",
    checkFee: true,
    processingDelayMs: 0,
    clock: null,
    dropConnectionAfterCommit: [],
    lateCommit: [],
    unavailability: null,
    responseDelay: null,
  });
});

test("business changes made during a fault show in reads and are enforced on writes: another party's application, a refunded order, a new return fee", async () => {
  await mock.reset("seed-1");

  const changed = await mock.app.inject({
    method: "POST",
    url: "/admin/business-changes",
    payload: {
      changes: [
        { kind: "other_application", id: "AS-OTHER", orderId: "O1", lineId: "L1", quantity: 1 },
        { kind: "order_refunded", orderId: "O2" },
        { kind: "return_fee", returnFeeCents: 1200 },
      ],
    },
  });

  expect(changed.statusCode).toBe(204);
  const aftersales = await mock.app.inject({ url: "/customers/C1/aftersales?orderId=O1" });
  expect(aftersales.json()).toMatchObject([
    {
      id: "AS-OTHER",
      lineId: "L1",
      quantity: 1,
      status: "in_progress",
      returnFeeCents: 800,
      clientRef: null,
    },
  ]);
  const o1 = await mock.app.inject({ url: "/customers/C1/orders/O1" });
  expect(o1.json().lines[0]).toMatchObject({ id: "L1", returnableQuantity: 1 });
  const o2 = await mock.app.inject({ url: "/customers/C2/orders/O2" });
  expect(o2.json()).toMatchObject({ status: "refunded", lines: [{ returnableQuantity: 0 }] });
  const rules = await mock.app.inject({ url: "/customers/C1/orders/O1/aftersales-rules" });
  expect(rules.json()).toMatchObject({ returnFeeCents: 1200 });
  const staleFee = await write("/aftersales", "op-create-1", {
    orderId: "O1",
    lineId: "L2",
    quantity: 1,
    reason: "Arrived broken",
    returnFeeCents: 800,
  });
  expect(staleFee.json()).toMatchObject({ error: { code: "FEE_CHANGED" } });
});

test("a business change the data does not allow is refused, and none of its batch is made", async () => {
  await mock.reset("seed-1");

  const refused = await mock.app.inject({
    method: "POST",
    url: "/admin/business-changes",
    payload: {
      changes: [
        { kind: "return_fee", returnFeeCents: 1200 },
        { kind: "order_refunded", orderId: "NO-SUCH-ORDER" },
      ],
    },
  });

  expect(refused.statusCode).toBe(409);
  const rules = await mock.app.inject({ url: "/customers/C1/orders/O1/aftersales-rules" });
  expect(rules.json()).toMatchObject({ returnFeeCents: 800 });
});

test("the admin interface does not exist unless enabled", async () => {
  const pool = new pg.Pool({ connectionString: requireEnv("BUSINESS_DATABASE_URL") });
  const app = buildApp({ pool });
  try {
    const reset = await app.inject({ method: "POST", url: "/admin/reset", payload: {} });
    const config = await app.inject({ method: "PATCH", url: "/admin/config", payload: {} });

    expect([reset.statusCode, config.statusCode]).toEqual([404, 404]);
  } finally {
    await app.close();
    await pool.end();
  }
});

test("the admin listing of a customer's aftersales matches the public query and keeps answering through an unavailability window", async () => {
  await mock.reset("seed-1");
  const { aftersalesId, shipmentId } = await submitReturn("op-create-1", "op-ship-1");
  await mock.app.inject({
    method: "POST",
    url: "/admin/business-changes",
    payload: {
      changes: [
        { kind: "other_application", id: "AS-OTHER", orderId: "O1", lineId: "L2", quantity: 1 },
      ],
    },
  });
  const published = (await mock.app.inject({ url: "/customers/C1/aftersales" })).json();
  await mock.configure({ unavailability: { scope: "all", durationMs: 60_000 } });

  const listed = await mock.app.inject({ url: "/admin/customers/C1/aftersales" });
  const publicMeanwhile = await mock.app.inject({ url: "/customers/C1/aftersales" });

  expect(publicMeanwhile.statusCode).toBe(503);
  expect(listed.statusCode).toBe(200);
  expect(listed.json()).toEqual(published);
  expect(listed.json()).toMatchObject([
    {
      id: aftersalesId,
      clientRef: "op-create-1",
      returnShipment: { id: shipmentId, aftersalesId, clientRef: "op-ship-1" },
    },
    { id: "AS-OTHER", clientRef: null, returnShipment: null },
  ]);
  expect((await mock.app.inject({ url: "/admin/customers/C2/aftersales" })).json()).toEqual([]);
});
