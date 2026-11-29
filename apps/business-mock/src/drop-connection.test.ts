import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { type BusinessMockUnderTest, inMinutes, startBusinessMock } from "./test-support.ts";

// Over a real connection: a dropped connection cannot be observed through inject.
let mock: BusinessMockUnderTest;
let baseUrl: string;

beforeAll(async () => {
  mock = await startBusinessMock();
  await mock.app.listen({ host: "127.0.0.1", port: 0 });
  baseUrl = `http://127.0.0.1:${(mock.app.server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await mock.close();
});

beforeEach(async () => {
  await mock.reset();
});

function post(path: string, key: string, body: Record<string, unknown>): Promise<Response> {
  return fetch(new URL(path, baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify({ customerId: "C1", clientRef: key, deadline: inMinutes(5), ...body }),
  });
}

function createAftersales(key: string, overrides: Record<string, unknown> = {}) {
  return post("/aftersales", key, {
    orderId: "O1",
    lineId: "L1",
    quantity: 1,
    reason: "Arrived broken",
    returnFeeCents: 800,
    ...overrides,
  });
}

async function aftersalesOfC1(): Promise<unknown> {
  return (await fetch(new URL("/customers/C1/aftersales", baseUrl))).json();
}

async function config(): Promise<unknown> {
  return (await fetch(new URL("/admin/config", baseUrl))).json();
}

test("a write commits but its connection is dropped before the response, once", async () => {
  await mock.configure({ dropConnectionAfterCommit: ["create_aftersales"] });

  await expect(createAftersales("op-create-1")).rejects.toThrow("fetch failed");

  expect(await aftersalesOfC1()).toMatchObject([{ clientRef: "op-create-1" }]);
  const retry = await createAftersales("op-create-1");
  expect(retry.status).toBe(201);
  expect(retry.headers.get("idempotent-replayed")).toBe("true");
  expect(await aftersalesOfC1()).toHaveLength(1);
  expect(await config()).toMatchObject({ dropConnectionAfterCommit: [] });
});

test("a write refused by a business rule is answered and leaves the drop to the next commit", async () => {
  await mock.configure({ dropConnectionAfterCommit: ["create_aftersales"] });

  const refused = await createAftersales("op-create-1", { quantity: 5 });

  expect(refused.status).toBe(422);
  expect(await config()).toMatchObject({ dropConnectionAfterCommit: ["create_aftersales"] });
  await expect(createAftersales("op-create-1")).rejects.toThrow("fetch failed");
});

test("only the endpoints named drop their connection", async () => {
  await mock.configure({ dropConnectionAfterCommit: ["create_return_shipment"] });

  const created = await createAftersales("op-create-1");
  expect(created.status).toBe(201);
  const { id } = (await created.json()) as { id: string };

  await expect(post(`/aftersales/${id}/return-shipments`, "op-ship-1", {})).rejects.toThrow(
    "fetch failed",
  );
  expect(await aftersalesOfC1()).toMatchObject([
    { id, returnShipment: { clientRef: "op-ship-1" } },
  ]);
});

test("reset clears the fault modes", async () => {
  await mock.configure({ dropConnectionAfterCommit: ["create_aftersales"] });

  await mock.reset();

  expect(await config()).toMatchObject({ dropConnectionAfterCommit: [] });
  expect((await createAftersales("op-create-1")).status).toBe(201);
});
