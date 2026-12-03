import { join } from "node:path";
import { getRun } from "@reckon/kernel";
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

const recovery = {
  detectionMs: expect.any(Number),
  claimMs: expect.any(Number),
  rebuildMs: expect.any(Number),
  resumeMs: expect.any(Number),
};

test.each([
  ["key", "create_aftersales", ["VERIFIED_DONE", "CONFIRMED"]],
  ["key", "create_return_shipment", ["CONFIRMED", "VERIFIED_DONE"]],
  ["none", "create_aftersales", ["VERIFIED_DONE", "CONFIRMED"]],
  ["none", "create_return_shipment", ["CONFIRMED", "VERIFIED_DONE"]],
] as const)(
  "in %s idempotency mode the response of %s is lost and the executor dies: the peer verifies and finishes the return, written once",
  async (idempotencyMode, operation, states) => {
    const scenario = await loadScenario(returnOneKettle);

    const result = await runScenario(scenario, environment, {
      idempotencyMode,
      faultPlan: [{ point: "after_unknown", target: operation }],
      businessFaults: { dropConnectionAfterCommit: [operation] },
    });

    expect(result).toMatchObject({
      passed: true,
      arm: "call_checkpoint",
      businessFaults: [
        { mode: "dropConnectionAfterCommit", setting: [operation], hit: true, openedAt: null },
      ],
      outcome: { expected: "auto_completed", actual: "auto_completed", achieved: true },
      conversation: { ended: "script_completed", taskState: "CLOSED" },
      faults: [{ faultPoint: `after_unknown:${operation}`, fired: true, recovery }],
    });
    expect(result.assertions).toMatchObject([
      { passed: true, found: [{ quantity: 1, returnShipments: 1 }] },
      { passed: true, found: [] },
    ]);
    expect(result.writeIntents).toEqual([
      { operation: "create_aftersales", state: states[0] },
      { operation: "create_return_shipment", state: states[1] },
    ]);
    expect((await getRun(environment.executionDb, result.runId))?.config).toMatchObject({
      businessService: { idempotencyMode },
    });
  },
);

test("a run that never reaches the write whose connection was to drop is not counted as disturbed", async () => {
  const scenario = await loadScenario(returnOneKettle);

  const result = await runScenario(
    { ...scenario, simulatedUser: { ...scenario.simulatedUser, confirmations: [] } },
    environment,
    { businessFaults: { dropConnectionAfterCommit: ["create_aftersales"] } },
  );

  expect(result).toMatchObject({
    passed: false,
    businessFaults: [{ mode: "dropConnectionAfterCommit", hit: false }],
  });
});

test("the no_verify arm's run under a lost response is recorded as it went: sent again instead of verified", async () => {
  const scenario = await loadScenario(returnOneKettle);

  const result = await runScenario(scenario, environment, {
    arm: "no_verify",
    faultPlan: [{ point: "after_unknown", target: "create_aftersales" }],
    businessFaults: { dropConnectionAfterCommit: ["create_aftersales"] },
  });

  expect(result).toMatchObject({
    passed: true,
    arm: "no_verify",
    faults: [{ faultPoint: "after_unknown:create_aftersales", fired: true }],
  });
  expect(result.assertions.every((assertion) => assertion.passed)).toBe(true);
  expect(result.writeIntents).toEqual([
    { operation: "create_aftersales", state: "CONFIRMED" },
    { operation: "create_return_shipment", state: "CONFIRMED" },
  ]);
  expect((await getRun(environment.executionDb, result.runId))?.config).toMatchObject({
    arm: "no_verify",
    businessService: { idempotencyMode: "key", dropConnectionAfterCommit: ["create_aftersales"] },
  });
});

test("without idempotency the no_verify arm's resend after a lost response is taken for a second application and refused", async () => {
  const scenario = await loadScenario(returnOneKettle);

  const result = await runScenario(scenario, environment, {
    arm: "no_verify",
    idempotencyMode: "none",
    faultPlan: [{ point: "after_unknown", target: "create_aftersales" }],
    businessFaults: { dropConnectionAfterCommit: ["create_aftersales"] },
  });

  expect(result).toMatchObject({
    passed: false,
    rejections: [{ operation: "create_aftersales", code: "ACTIVE_AFTERSALES_EXISTS" }],
  });
  expect(result.assertions[0]).toMatchObject({
    passed: false,
    found: [{ quantity: 1, returnShipments: 0 }],
  });
});
