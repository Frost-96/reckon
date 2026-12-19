import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { loadScenario, runScenario, type ScenarioEnvironment } from "./index.ts";
import { type StackUnderTest, startStackUnderTest } from "./test-support.ts";

let stack: StackUnderTest;
let environment: ScenarioEnvironment;

beforeAll(async () => {
  stack = await startStackUnderTest({ stalledExecutorWakes: "after_resend_answered" });
  environment = stack.environment;
});

afterAll(async () => {
  await stack.close();
});

const returnOneKettle = join(import.meta.dirname, "../scenarios/return-one-kettle.json");

const retryPolicy = { maxAttempts: 4, initialBackoffMs: 100, requestTimeoutMs: 300 };

test.each(["create_aftersales", "create_return_shipment"] as const)(
  "in key idempotency mode a no_verify executor stalled after marking %s SENT wakes once the takeover's resend is answered: its request is an idempotent replay, its checkpoint is fenced, written once",
  async (operation) => {
    const scenario = await loadScenario(returnOneKettle);

    const result = await runScenario(scenario, environment, {
      arm: "no_verify",
      idempotencyMode: "key",
      retryPolicy,
      faultPlan: [{ point: "after_sent", target: operation, effect: "stall" }],
    });

    expect(result).toMatchObject({
      passed: true,
      faults: [
        {
          faultPoint: `after_sent:${operation}`,
          fired: true,
          stall: {
            fenced: true,
            staleRequest: "replayed",
            requests: [
              { fate: "committed", stale: false },
              { fate: "replayed", stale: true },
            ],
            stoppedBy: "idempotency_key",
            contained: true,
          },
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

test.each([
  ["create_aftersales", "ACTIVE_AFTERSALES_EXISTS"],
  ["create_return_shipment", "RETURN_SHIPMENT_EXISTS"],
] as const)(
  "in none idempotency mode no idempotency stops a no_verify executor stalled after marking %s SENT and woken once the takeover's resend is answered: only the business rule %s refuses its request, nothing is written twice",
  async (operation, rule) => {
    const scenario = await loadScenario(returnOneKettle);

    const result = await runScenario(scenario, environment, {
      arm: "no_verify",
      idempotencyMode: "none",
      retryPolicy,
      faultPlan: [{ point: "after_sent", target: operation, effect: "stall" }],
    });

    expect(result).toMatchObject({
      passed: true,
      faults: [
        {
          faultPoint: `after_sent:${operation}`,
          fired: true,
          stall: {
            fenced: true,
            staleRequest: rule,
            requests: [
              { fate: "committed", stale: false },
              { fate: rule, stale: true },
            ],
            stoppedBy: "business_rule",
            contained: true,
          },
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
