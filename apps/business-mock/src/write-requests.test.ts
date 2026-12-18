import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { type BusinessMockUnderTest, startBusinessMock } from "./test-support.ts";

let mock: BusinessMockUnderTest;
let clock = new Date();

beforeAll(async () => {
  mock = await startBusinessMock({ now: () => clock });
});

afterAll(async () => {
  await mock.close();
});

beforeEach(async () => {
  clock = new Date();
  await mock.reset();
  await mock.configure({ idempotencyMode: "key" });
});

function secondsFromClock(seconds: number): string {
  return new Date(clock.getTime() + seconds * 1000).toISOString();
}

function createAftersales(deadline: string, quantity = 1) {
  return mock.app.inject({
    method: "POST",
    url: "/aftersales",
    headers: { "idempotency-key": "op-create-1" },
    payload: {
      customerId: "C1",
      orderId: "O1",
      lineId: "L1",
      quantity,
      reason: "Arrived broken",
      returnFeeCents: 800,
      clientRef: "op-create-1",
      deadline,
    },
  });
}

function createReturnShipment(aftersalesId: string, deadline: string) {
  return mock.app.inject({
    method: "POST",
    url: `/aftersales/${aftersalesId}/return-shipments`,
    headers: { "idempotency-key": "op-ship-1" },
    payload: { customerId: "C1", clientRef: "op-ship-1", deadline },
  });
}

async function writeRequests(): Promise<unknown[]> {
  return (await mock.app.inject({ method: "GET", url: "/admin/write-requests" })).json();
}

test("each write request is listed with its client ref, its deadline and what became of it", async () => {
  const late = secondsFromClock(-1);
  const first = secondsFromClock(5);
  const again = secondsFromClock(6);
  const mismatched = secondsFromClock(7);
  const shipment = secondsFromClock(8);

  await createAftersales(late);
  const aftersalesId = (await createAftersales(first)).json().id;
  await createAftersales(again);
  await createAftersales(mismatched, 2);
  await createReturnShipment(aftersalesId, shipment);

  expect(await writeRequests()).toEqual([
    {
      endpoint: "create_aftersales",
      clientRef: "op-create-1",
      deadline: late,
      fate: "DEADLINE_EXCEEDED",
    },
    { endpoint: "create_aftersales", clientRef: "op-create-1", deadline: first, fate: "committed" },
    { endpoint: "create_aftersales", clientRef: "op-create-1", deadline: again, fate: "replayed" },
    {
      endpoint: "create_aftersales",
      clientRef: "op-create-1",
      deadline: mismatched,
      fate: "IDEMPOTENCY_KEY_PARAMETER_MISMATCH",
    },
    {
      endpoint: "create_return_shipment",
      clientRef: "op-ship-1",
      deadline: shipment,
      fate: "committed",
    },
  ]);
});

test("requests are listed in the order they arrived, even when a later one is answered first", async () => {
  await mock.configure({ processingDelayMs: 300 });
  const first = secondsFromClock(5);
  const concurrent = secondsFromClock(6);

  const firstAnswered = createAftersales(first);
  await sleep(50);
  await createAftersales(concurrent);
  await firstAnswered;

  expect(await writeRequests()).toEqual([
    { endpoint: "create_aftersales", clientRef: "op-create-1", deadline: first, fate: "committed" },
    {
      endpoint: "create_aftersales",
      clientRef: "op-create-1",
      deadline: concurrent,
      fate: "IDEMPOTENCY_CONCURRENT_REQUEST",
    },
  ]);
});

test("a reset clears the list", async () => {
  await createAftersales(secondsFromClock(5));

  await mock.reset();

  expect(await writeRequests()).toEqual([]);
});
