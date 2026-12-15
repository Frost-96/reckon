import { setTimeout as sleep } from "node:timers/promises";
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

function createAftersales(clientRef = "op-create-1") {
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
      deadline: secondsFromClock(5),
    },
  });
}

async function lookUp(clientRef: string): Promise<unknown[]> {
  return (
    await mock.app.inject({ method: "GET", url: `/customers/C1/aftersales?clientRef=${clientRef}` })
  ).json();
}

async function heldWrites(): Promise<unknown[]> {
  return (await mock.app.inject({ method: "GET", url: "/admin/held-writes" })).json();
}

async function heldOnce(): Promise<void> {
  while ((await heldWrites()).length === 0) {
    await sleep(5);
  }
  expect(await heldWrites()).toEqual([{ endpoint: "create_aftersales", clientRef: "op-create-1" }]);
}

describe.each(["key", "none"] as const)("in %s idempotency mode", (idempotencyMode) => {
  beforeEach(async () => {
    await mock.configure({ idempotencyMode, lateCommit: ["create_aftersales"] });
  });

  test("a write held until its client ref was looked up is then refused as past its deadline", async () => {
    const late = createAftersales();
    await heldOnce();
    clock = new Date(clock.getTime() + 7_000);

    const verified = await lookUp("op-create-1");
    const response = await late;

    expect(verified).toEqual([]);
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: "DEADLINE_EXCEEDED" } });
    expect(await lookUp("op-create-1")).toEqual([]);
    expect(await heldWrites()).toEqual([]);
  });

  test("the resend after the lookup is the one that commits, and the late write adds nothing", async () => {
    const late = createAftersales();
    await heldOnce();
    clock = new Date(clock.getTime() + 7_000);
    await lookUp("op-create-1");

    const [resent, refused] = await Promise.all([createAftersales(), late]);

    expect(resent.statusCode).toBe(201);
    expect(refused.json()).toMatchObject({ error: { code: "DEADLINE_EXCEEDED" } });
    expect(await lookUp("op-create-1")).toHaveLength(1);
  });

  test("a lookup of another client ref does not let the held write through", async () => {
    const late = createAftersales();
    await heldOnce();

    await lookUp("op-someone-else");

    expect(await heldWrites()).toEqual([
      { endpoint: "create_aftersales", clientRef: "op-create-1" },
    ]);
    await lookUp("op-create-1");
    await late;
  });

  test("only the next write to the endpoint is held, and a held write still inside its deadline is handled as usual", async () => {
    const held = createAftersales();
    await heldOnce();

    const next = await createAftersales("op-create-2");
    await lookUp("op-create-1");
    const released = await held;

    expect(next.statusCode).toBe(201);
    expect(released.json()).toMatchObject({ error: { code: "ACTIVE_AFTERSALES_EXISTS" } });
  });
});

test("listing the customer's aftersales through the admin interface leaves a held write held", async () => {
  await mock.configure({ lateCommit: ["create_aftersales"] });
  const late = createAftersales();
  await heldOnce();

  const listed = await mock.app.inject({ method: "GET", url: "/admin/customers/C1/aftersales" });

  expect(listed.json()).toEqual([]);
  expect(await heldWrites()).toEqual([{ endpoint: "create_aftersales", clientRef: "op-create-1" }]);
  await lookUp("op-create-1");
  await late;
});
