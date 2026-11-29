import { createTask, listWriteIntents, postCustomerMessage } from "@reckon/kernel";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import {
  type AftersalesUnderTest,
  lastToolResult,
  startAftersalesUnderTest,
} from "./test-support.ts";

// The business service is briefly unavailable; the kernel's bounded retries ride it out.

let env: AftersalesUnderTest;

beforeAll(async () => {
  env = await startAftersalesUnderTest({
    executor: {
      retryPolicy: {
        maxAttempts: 4,
        initialBackoffMs: 100,
        backoffMultiplier: 2,
        requestTimeoutMs: 500,
      },
    },
  });
});

afterAll(async () => {
  await env.close();
});

beforeEach(async () => {
  await env.mock.reset();
});

async function aftersalesOf(customerId: string): Promise<unknown[]> {
  const response = await env.mock.app.inject({ url: `/customers/${customerId}/aftersales` });
  return response.json();
}

// When the mock's fault window opened: proof that the run was disturbed at all.
async function unavailableSince(): Promise<string | null> {
  const response = await env.mock.app.inject({ url: "/admin/config" });
  return response.json().unavailability?.openedAt ?? null;
}

const kettleReturn = {
  orderId: "O1",
  lineId: "L1",
  quantity: 1,
  reason: "尺寸不合适",
  returnFeeCents: 800,
};

async function lookUpOrder() {
  const task = await createTask(env.db, { customerId: "C1" });
  await postCustomerMessage(env.db, task.id, "订单 O1 还能退吗？");
  const model = await env.runTurn([
    { toolCalls: [{ name: "query_order", arguments: { orderId: "O1" } }] },
    { content: "还可以退。" },
  ]);
  return lastToolResult(model.requests[1]);
}

test("an order lookup the business service turns away for a moment is made again and answered", async () => {
  await env.mock.configure({ unavailability: { scope: "reads", durationMs: 150 } });

  const result = await lookUpOrder();

  expect(await unavailableSince()).not.toBeNull();
  expect(result).toMatchObject({ id: "O1", lines: [{ returnableQuantity: 2 }, {}] });
});

test("an order lookup answered too slowly is abandoned at the timeout and made again", async () => {
  await env.mock.configure({
    responseDelay: { scope: "reads", delayMs: 3_000, durationMs: 300 },
  });
  const start = performance.now();

  const result = await lookUpOrder();

  // Well before the slow answer would have come.
  expect(performance.now() - start).toBeLessThan(2_000);
  expect(result).toMatchObject({ id: "O1", lines: [{ returnableQuantity: 2 }, {}] });
});

test("a return the business service turns away for a moment is resent until taken, and written exactly once", async () => {
  const taskId = await env.confirmedReturn("C1", kettleReturn);
  await env.mock.configure({ unavailability: { scope: "writes", durationMs: 150 } });

  await env.runTurn([
    { toolCalls: [{ name: "submit_return", arguments: kettleReturn }] },
    { content: "退货已提交。" },
  ]);

  expect(await unavailableSince()).not.toBeNull();
  const records = await aftersalesOf("C1");
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    lineId: "L1",
    quantity: 1,
    returnShipment: { id: expect.any(String) },
  });
  expect((await listWriteIntents(env.db, taskId)).map((intent) => intent.state)).toEqual([
    "CONFIRMED",
    "CONFIRMED",
  ]);
});
