import { startLogicalClock } from "@reckon/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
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
});

function secondsFromClock(seconds: number): string {
  return new Date(clock.getTime() + seconds * 1000).toISOString();
}

function createAftersales(deadline: string, clientRef = "op-create-1") {
  return mock.app.inject({
    method: "POST",
    url: "/aftersales",
    headers: { "idempotency-key": clientRef },
    payload: {
      customerId: "C1",
      orderId: "O1",
      lineId: "L1",
      quantity: 1,
      reason: "Arrived broken",
      returnFeeCents: 800,
      clientRef,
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

async function aftersalesOfC1(): Promise<Array<{ returnShipment: unknown }>> {
  return (await mock.app.inject({ method: "GET", url: "/customers/C1/aftersales" })).json();
}

const deadlineExceeded = { error: { code: "DEADLINE_EXCEEDED", message: expect.any(String) } };

describe.each(["key", "none"] as const)("in %s idempotency mode", (idempotencyMode) => {
  beforeEach(async () => {
    await mock.configure({ idempotencyMode });
  });

  test("a write arriving after its deadline is refused and nothing is committed", async () => {
    const late = await createAftersales(secondsFromClock(-1));

    expect(late.statusCode).toBe(422);
    expect(late.json()).toEqual(deadlineExceeded);
    expect(await aftersalesOfC1()).toEqual([]);
  });

  test("a write whose processing runs past its deadline is refused and nothing is committed", async () => {
    await mock.configure({ processingDelayMs: 300 });
    const deadline = secondsFromClock(0.1);
    setTimeout(() => {
      clock = new Date(clock.getTime() + 200);
    }, 100);

    const overrun = await createAftersales(deadline);

    expect(overrun.statusCode).toBe(422);
    expect(overrun.json()).toEqual(deadlineExceeded);
    expect(await aftersalesOfC1()).toEqual([]);
  });

  test("a return shipment arriving after its deadline is refused and nothing is committed", async () => {
    const aftersalesId = (await createAftersales(secondsFromClock(60))).json().id;

    const late = await createReturnShipment(aftersalesId, secondsFromClock(-1));

    expect(late.statusCode).toBe(422);
    expect(late.json()).toEqual(deadlineExceeded);
    expect(await aftersalesOfC1()).toMatchObject([{ returnShipment: null }]);
  });

  test("the same write sent again with a fresh deadline goes through", async () => {
    await createAftersales(secondsFromClock(-1));

    const resent = await createAftersales(secondsFromClock(5));

    expect(resent.statusCode).toBe(201);
    expect(await aftersalesOfC1()).toHaveLength(1);
  });

  test("the deadline is read on the business clock", async () => {
    await mock.configure({ clock: startLogicalClock(60, clock) });
    const deadline = secondsFromClock(30);
    clock = new Date(clock.getTime() + 1000);

    const late = await createAftersales(deadline);

    expect(late.json()).toEqual(deadlineExceeded);
  });
});

test("a late resend of a write that already went through is refused rather than replayed", async () => {
  await mock.configure({ idempotencyMode: "key" });
  await createAftersales(secondsFromClock(5));

  const late = await createAftersales(secondsFromClock(-1));

  expect(late.json()).toEqual(deadlineExceeded);
  expect(await aftersalesOfC1()).toHaveLength(1);
});
