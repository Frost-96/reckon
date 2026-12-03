import { startLogicalClock } from "@reckon/shared";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { type BusinessMockUnderTest, inMinutes, startBusinessMock } from "./test-support.ts";

let mock: BusinessMockUnderTest;
// The mock's business clock, moved by the tests.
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

function advance(ms: number): void {
  clock = new Date(clock.getTime() + ms);
}

function createAftersales(key: string) {
  return mock.app.inject({
    method: "POST",
    url: "/aftersales",
    headers: { "idempotency-key": key },
    payload: {
      customerId: "C1",
      orderId: "O1",
      lineId: "L1",
      quantity: 1,
      reason: "Arrived broken",
      returnFeeCents: 800,
      clientRef: key,
      deadline: inMinutes(5),
    },
  });
}

function queryOrder() {
  return mock.app.inject({ method: "GET", url: "/customers/C1/orders/O1" });
}

async function aftersalesOfC1(): Promise<unknown[]> {
  return (await mock.app.inject({ method: "GET", url: "/customers/C1/aftersales" })).json();
}

test("writes get 503 for the window their first request opens, and nothing is committed until it closes", async () => {
  await mock.configure({ unavailability: { scope: "writes", durationMs: 60_000 } });

  const first = await createAftersales("op-create-1");
  advance(59_000);
  const stillInside = await createAftersales("op-create-1");
  const readMeanwhile = await queryOrder();
  const recordsMeanwhile = await aftersalesOfC1();
  advance(1_000);
  const afterWindow = await createAftersales("op-create-1");

  for (const refused of [first, stillInside]) {
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toEqual({
      error: { code: "SERVICE_UNAVAILABLE", message: expect.any(String) },
    });
  }
  expect(readMeanwhile.statusCode).toBe(200);
  expect(recordsMeanwhile).toEqual([]);
  // The refused requests took no idempotency key: this is a first write, not a replay.
  expect(afterWindow.statusCode).toBe(201);
  expect(afterWindow.headers["idempotent-replayed"]).toBeUndefined();
  expect(await aftersalesOfC1()).toHaveLength(1);
});

async function timed<T>(request: () => Promise<T>): Promise<{ response: T; ms: number }> {
  const start = performance.now();
  const response = await request();
  return { response, ms: performance.now() - start };
}

test("reads answer late during the delay window their first request opens, and on time after it", async () => {
  await mock.configure({
    responseDelay: { scope: "reads", delayMs: 400, durationMs: 60_000 },
  });

  const delayed = await timed(queryOrder);
  const write = await timed(() => createAftersales("op-create-1"));
  advance(60_000);
  const afterWindow = await timed(queryOrder);

  expect(delayed.response.statusCode).toBe(200);
  expect(delayed.ms).toBeGreaterThanOrEqual(400);
  expect(write.response.statusCode).toBe(201);
  expect(write.ms).toBeLessThan(400);
  expect(afterWindow.response.statusCode).toBe(200);
  expect(afterWindow.ms).toBeLessThan(400);
});

test("a write whose response is delayed has already committed while the response is held back", async () => {
  await mock.configure({
    responseDelay: { scope: "writes", delayMs: 500, durationMs: 60_000 },
  });

  const write = createAftersales("op-create-1");
  await new Promise((resolve) => setTimeout(resolve, 200));
  const recordsWhileHeld = await aftersalesOfC1();

  expect(recordsWhileHeld).toMatchObject([{ clientRef: "op-create-1" }]);
  expect((await write).statusCode).toBe(201);
});

test("an unavailability window over all routes refuses reads too, while health and admin still answer", async () => {
  await mock.configure({ unavailability: { scope: "all", durationMs: 1_000 } });
  const before = await mock.app.inject({ method: "GET", url: "/admin/config" });

  const read = await queryOrder();
  const health = await mock.app.inject({ method: "GET", url: "/health" });
  const after = await mock.app.inject({ method: "GET", url: "/admin/config" });

  expect(read.statusCode).toBe(503);
  expect(health.statusCode).toBe(200);
  expect(before.json().unavailability).toEqual({ scope: "all", durationMs: 1_000, openedAt: null });
  // The window opened with the read, by the mock's clock.
  expect(after.json().unavailability).toEqual({
    scope: "all",
    durationMs: 1_000,
    openedAt: clock.toISOString(),
  });
});

// ADR 0002: business time runs on the logical clock the run configures, T0 + (now − R0) × k,
// here starting at the test's clock.
function logicalClock(rate: number) {
  return startLogicalClock(rate, clock);
}

test("under a logical clock an unavailability window of hours closes after as many real seconds", async () => {
  await mock.configure({
    clock: logicalClock(3600),
    unavailability: { scope: "writes", durationMs: 3 * 60 * 60_000 },
  });

  const first = await createAftersales("op-create-1");
  advance(2_900);
  const stillInside = await createAftersales("op-create-1");
  advance(100);
  const afterWindow = await createAftersales("op-create-1");

  expect([first.statusCode, stillInside.statusCode, afterWindow.statusCode]).toEqual([
    503, 503, 201,
  ]);
});

test("the aftersales window is judged by the logical clock too, and a reset puts the wall clock back", async () => {
  const businessClock = logicalClock(3600);
  await mock.configure({ clock: businessClock });
  // Five real minutes are five logical days: O1, delivered two days ago, is past its 7-day window.
  advance(5 * 60_000);

  const rules = await mock.app.inject({ url: "/customers/C1/orders/O1/aftersales-rules" });
  const write = await createAftersales("op-create-1");
  const config = await mock.app.inject({ url: "/admin/config" });
  await mock.reset();
  const rulesAfterReset = await mock.app.inject({
    url: "/customers/C1/orders/O1/aftersales-rules",
  });

  expect(rules.json()).toMatchObject({ withinReturnWindow: false });
  expect(write.json()).toMatchObject({ error: { code: "AFTERSALES_WINDOW_EXPIRED" } });
  expect(config.json().clock).toEqual(businessClock);
  expect(rulesAfterReset.json()).toMatchObject({ withinReturnWindow: true });
});
