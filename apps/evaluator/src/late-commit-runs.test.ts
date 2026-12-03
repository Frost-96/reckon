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
  "in %s idempotency mode %s is held until verified: the verdict is absent, the resend commits, the late write is turned away, written once",
  async (idempotencyMode, operation) => {
    const scenario = await loadScenario(returnOneKettle);

    const result = await runScenario(scenario, environment, {
      idempotencyMode,
      retryPolicy,
      businessFaults: { lateCommit: [operation] },
    });

    expect(result).toMatchObject({
      passed: true,
      businessFaults: [{ mode: "lateCommit", setting: [operation], hit: true }],
      outcome: { expected: "auto_completed", actual: "auto_completed", achieved: true },
      conversation: { ended: "script_completed", taskState: "CLOSED" },
      rejections: [],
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

test.each(["key", "none"] as const)(
  "in %s idempotency mode the handoff_on_failure arm verifies the held write as absent and hands off with nothing written",
  async (idempotencyMode) => {
    const scenario = await loadScenario(returnOneKettle);

    const result = await runScenario(
      {
        ...scenario,
        expected: {
          outcome: "handed_off",
          business: [
            { kind: "aftersales", orderId: "O1", lineId: "L1", includeSeeded: true, count: 0 },
          ],
        },
      },
      environment,
      {
        arm: "handoff_on_failure",
        idempotencyMode,
        retryPolicy,
        businessFaults: { lateCommit: ["create_aftersales"] },
      },
    );

    expect(result).toMatchObject({
      passed: true,
      businessFaults: [{ mode: "lateCommit", hit: true }],
      writeIntents: [{ operation: "create_aftersales", state: "VERIFIED_ABSENT" }],
      handoff: { consistent: true, info: { reason: "WRITE_OUTCOME_UNKNOWN" } },
    });
  },
);
