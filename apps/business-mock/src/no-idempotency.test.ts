import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { type BusinessMockUnderTest, inMinutes, startBusinessMock } from "./test-support.ts";

let mock: BusinessMockUnderTest;

beforeAll(async () => {
  mock = await startBusinessMock();
});

afterAll(async () => {
  await mock.close();
});

beforeEach(async () => {
  await mock.reset();
});

function createAftersales(
  overrides: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  return mock.app.inject({
    method: "POST",
    url: "/aftersales",
    headers,
    payload: {
      customerId: "C1",
      orderId: "O1",
      lineId: "L1",
      quantity: 1,
      reason: "Arrived broken",
      returnFeeCents: 800,
      clientRef: "op-create-1",
      deadline: inMinutes(5),
      ...overrides,
    },
  });
}

function createReturnShipment(aftersalesId: string, clientRef = "op-ship-1") {
  return mock.app.inject({
    method: "POST",
    url: `/aftersales/${aftersalesId}/return-shipments`,
    headers: { "idempotency-key": clientRef },
    payload: { customerId: "C1", clientRef, deadline: inMinutes(5) },
  });
}

async function aftersalesOfC1(query = ""): Promise<Array<{ id: string; lineId: string }>> {
  return (await mock.app.inject({ method: "GET", url: `/customers/C1/aftersales${query}` })).json();
}

describe("without idempotency", () => {
  beforeEach(async () => {
    await mock.configure({ idempotencyMode: "none" });
  });

  test("a write needs no idempotency key", async () => {
    const created = await createAftersales();

    expect(created.statusCode).toBe(201);
  });

  test("a write sent again is handled as a new request, not answered with the original", async () => {
    await createAftersales({}, { "idempotency-key": "op-create-1" });

    const again = await createAftersales({}, { "idempotency-key": "op-create-1" });

    expect(again.statusCode).toBe(422);
    expect(again.json()).toMatchObject({ error: { code: "ACTIVE_AFTERSALES_EXISTS" } });
    expect(again.headers["idempotent-replayed"]).toBeUndefined();
  });

  test("the same key with other parameters is not taken for a mismatch", async () => {
    await createAftersales({ quantity: 1 }, { "idempotency-key": "op-create-1" });

    const other = await createAftersales(
      { lineId: "L2", quantity: 1 },
      { "idempotency-key": "op-create-1" },
    );

    expect(other.statusCode).toBe(201);
  });

  test("the client ref is not unique: two writes under one ref both create, each with its own number", async () => {
    const first = await createAftersales({ lineId: "L1" });
    const second = await createAftersales({ lineId: "L2" });

    expect([first.statusCode, second.statusCode]).toEqual([201, 201]);
    expect(first.json().id).not.toBe(second.json().id);
    expect((await aftersalesOfC1("?clientRef=op-create-1")).map((record) => record.lineId)).toEqual(
      ["L1", "L2"],
    );
  });

  test("document numbers still follow from the seed and the client ref alone", async () => {
    const numbers = async () => {
      await mock.reset("seed-1");
      await mock.configure({ idempotencyMode: "none" });
      const first = (await createAftersales({ lineId: "L1" })).json().id;
      const second = (await createAftersales({ lineId: "L2" })).json().id;
      const shipment = (await createReturnShipment(first)).json().id;
      return [first, second, shipment];
    };

    expect(await numbers()).toEqual(await numbers());
  });

  test("the first record under a client ref gets the number the key mode would give it", async () => {
    const withoutKeys = (await createAftersales()).json().id;
    await mock.reset();
    await mock.configure({ idempotencyMode: "key" });

    const withKeys = (await createAftersales({}, { "idempotency-key": "op-create-1" })).json().id;

    expect(withoutKeys).toBe(withKeys);
  });
});

describe.each(["key", "none"] as const)(
  "looking up by client ref in %s mode",
  (idempotencyMode) => {
    beforeEach(async () => {
      await mock.configure({ idempotencyMode });
    });

    test("finds the aftersales order written under the ref, and nothing for an unknown ref", async () => {
      const created = await createAftersales({}, { "idempotency-key": "op-create-1" });
      await createAftersales(
        { lineId: "L2", clientRef: "op-create-2" },
        { "idempotency-key": "op-create-2" },
      );

      expect(await aftersalesOfC1("?clientRef=op-create-1")).toEqual([created.json()]);
      expect(await aftersalesOfC1("?clientRef=op-never-sent")).toEqual([]);
    });

    test("finds the aftersales order whose return shipment was written under the ref", async () => {
      const aftersalesId = (await createAftersales({}, { "idempotency-key": "op-create-1" })).json()
        .id;
      const shipment = await createReturnShipment(aftersalesId);

      expect(await aftersalesOfC1("?clientRef=op-ship-1")).toMatchObject([
        { id: aftersalesId, returnShipment: shipment.json() },
      ]);
    });
  },
);
