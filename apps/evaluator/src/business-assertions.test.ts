import { aftersalesOrders, returnShipments } from "@reckon/business-mock/schema";
import { type BusinessMockUnderTest, startBusinessMock } from "@reckon/business-mock/test-support";
import type { HandoffWriteIntent } from "@reckon/kernel";
import { requireEnv } from "@reckon/shared";
import { grantReadAccess } from "@reckon/shared/testing";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import {
  type BusinessReader,
  checkBusinessAssertions,
  checkHandoffConsistency,
  connectBusinessReader,
} from "./business-assertions.ts";
import type { BusinessAssertion } from "./scenario.ts";

// Business data written straight into the mock's database, as the business service would have
// committed it; the evaluator judges it through its read-only role.
let mock: BusinessMockUnderTest;
let business: BusinessReader;
let owner: pg.Pool;

beforeAll(async () => {
  mock = await startBusinessMock();
  owner = new pg.Pool({ connectionString: mock.databaseUrl });
  business = connectBusinessReader(
    await grantReadAccess(mock.databaseUrl, requireEnv("BUSINESS_READER_DATABASE_URL")),
  );
});

afterAll(async () => {
  await business.close();
  await owner.end();
  await mock.close();
});

beforeEach(async () => {
  await mock.reset();
});

const oneKettleReturned: BusinessAssertion = {
  kind: "aftersales",
  orderId: "O1",
  lineId: "L1",
  count: 1,
  includeSeeded: true,
  quantity: 1,
  returnShipment: true,
};

async function writeReturn(shipments: number): Promise<void> {
  const db = drizzle({ client: owner });
  await db.insert(aftersalesOrders).values({
    id: "AS-1",
    orderId: "O1",
    lineId: "L1",
    quantity: 1,
    reason: "不想要了",
    status: "in_progress",
    returnFeeCents: 800,
    clientRef: "op-1",
    deadline: new Date(),
  });
  for (let k = 1; k <= shipments; k++) {
    await db.insert(returnShipments).values({
      id: `RS-${k}`,
      aftersalesId: "AS-1",
      clientRef: `op-ship-${k}`,
      deadline: new Date(),
    });
  }
}

test("an aftersales order with its one return shipment is found once, with that shipment counted", async () => {
  await writeReturn(1);

  const [result] = await checkBusinessAssertions(business.db, [oneKettleReturned], new Set());

  expect(result).toMatchObject({
    passed: true,
    failures: [],
    found: [{ id: "AS-1", quantity: 1, returnShipments: 1 }],
  });
});

test("a duplicate return shipment fails the assertion as such, not as a second aftersales order", async () => {
  // The mock's idempotency key mode cannot write one; a business service without the constraint
  // (a resend under no idempotency) could.
  await owner.query(
    "alter table return_shipments drop constraint return_shipments_aftersales_id_key",
  );
  await writeReturn(2);

  const [result] = await checkBusinessAssertions(business.db, [oneKettleReturned], new Set());

  expect(result).toMatchObject({
    passed: false,
    failures: ["AS-1: has 2 return shipments, expected exactly 1"],
    found: [{ id: "AS-1", returnShipments: 2 }],
  });
});

function handedOver(
  operation: string,
  operationId: string,
  tookEffect: boolean | null,
): HandoffWriteIntent {
  return {
    tool: "submit_return",
    operation,
    operationId,
    state: tookEffect === true ? "CONFIRMED" : tookEffect === false ? "PREPARED" : "HANDOFF",
    parameters: {},
    result: null,
    error: null,
    verification: null,
    tookEffect,
  };
}

test("handoff information agrees with the business database when each write it says took effect is there once, by its client ref", async () => {
  await writeReturn(1);

  const result = await checkHandoffConsistency(business.db, [
    handedOver("create_aftersales", "op-1", true),
    handedOver("create_return_shipment", "op-ship-1", true),
    // Nobody can tell about this one, so it is not judged.
    handedOver("create_return_shipment", "op-ship-2", null),
  ]);

  expect(result).toEqual({ consistent: true, failures: [] });
});

test("handoff information disagrees with the business database where a write it calls absent is there, or one it calls written is not", async () => {
  await writeReturn(1);

  const result = await checkHandoffConsistency(business.db, [
    handedOver("create_aftersales", "op-other", true),
    handedOver("create_return_shipment", "op-ship-1", false),
  ]);

  expect(result).toEqual({
    consistent: false,
    failures: [
      "create_aftersales op-other: the handoff says it took effect, the business database has 0 records of it",
      "create_return_shipment op-ship-1: the handoff says it did not take effect, the business database has 1 record of it",
    ],
  });
});

test("an aftersales order expected without a return shipment fails when it has one", async () => {
  await writeReturn(1);

  const [result] = await checkBusinessAssertions(
    business.db,
    [{ ...oneKettleReturned, returnShipment: false }],
    new Set(),
  );

  expect(result).toMatchObject({
    passed: false,
    failures: ["AS-1: has 1 return shipments, expected none"],
  });
});
