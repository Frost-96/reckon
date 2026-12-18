import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { loadScenario, runScenario, type ScenarioEnvironment } from "./index.ts";
import { type StackUnderTest, startStackUnderTest } from "./test-support.ts";

let stack: StackUnderTest;
let environment: ScenarioEnvironment;

beforeAll(async () => {
  stack = await startStackUnderTest();
  environment = stack.environment;
});

afterAll(async () => {
  await stack.close();
});

const returnOneKettle = join(import.meta.dirname, "../scenarios/return-one-kettle.json");

const retryPolicy = { maxAttempts: 4, initialBackoffMs: 100, requestTimeoutMs: 300 };

test.each([
  ["key", "create_aftersales"],
  ["key", "create_return_shipment"],
  ["none", "create_aftersales"],
  ["none", "create_return_shipment"],
] as const)(
  "in %s idempotency mode an executor stalled after marking %s SENT wakes after the takeover: its request is refused past the deadline, its checkpoint is fenced, written once",
  async (idempotencyMode, operation) => {
    const scenario = await loadScenario(returnOneKettle);

    const result = await runScenario(scenario, environment, {
      idempotencyMode,
      retryPolicy,
      faultPlan: [{ point: "after_sent", target: operation, effect: "stall" }],
    });

    expect(result).toMatchObject({
      passed: true,
      faults: [
        {
          faultPoint: `after_sent:${operation}`,
          fired: true,
          stall: { fenced: true, staleRequest: "DEADLINE_EXCEEDED", stoppedBy: "deadline" },
        },
      ],
      outcome: { expected: "auto_completed", actual: "auto_completed", achieved: true },
      conversation: { ended: "script_completed", taskState: "CLOSED" },
    });
    expect(result.assertions).toMatchObject([
      { passed: true, found: [{ quantity: 1, returnShipments: 1 }] },
      { passed: true, found: [] },
    ]);
    expect(result.writeIntents).toEqual([
      { operation: "create_aftersales", state: "CONFIRMED" },
      { operation: "create_return_shipment", state: "CONFIRMED" },
    ]);
  },
);

test("a stall before anything was sent leaves no request behind, and the woken executor is fenced at its first checkpoint", async () => {
  const scenario = await loadScenario(returnOneKettle);

  const result = await runScenario(scenario, environment, {
    retryPolicy,
    faultPlan: [{ point: "after_prepared", target: "create_aftersales", effect: "stall" }],
  });

  expect(result).toMatchObject({
    passed: true,
    faults: [
      {
        fired: true,
        stall: { fenced: true, staleRequest: null, stoppedBy: null, contained: true },
      },
    ],
  });
  expect(result.writeIntents).toEqual([
    { operation: "create_aftersales", state: "CONFIRMED" },
    { operation: "create_return_shipment", state: "CONFIRMED" },
  ]);
});
