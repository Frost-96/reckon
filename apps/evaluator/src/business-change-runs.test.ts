import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { loadScenario, runScenario, type ScenarioEnvironment } from "./index.ts";
import { type StackUnderTest, startStackUnderTest } from "./test-support.ts";

// The condition "故障期间业务状态变化": the executor drops itself mid-return, someone else changes
// the business data while it is down, and the peer's recovery has to notice before writing.
let stack: StackUnderTest;
let environment: ScenarioEnvironment;

beforeAll(async () => {
  stack = await startStackUnderTest();
  environment = stack.environment;
});

afterAll(async () => {
  await stack.close();
});

const scenario = (name: string) =>
  loadScenario(join(import.meta.dirname, `../scenarios/${name}.json`));

const beforeCreating = [{ point: "after_prepared" as const, target: "create_aftersales" }];

test.each([true, false])(
  "a fee changed during the fault is reconfirmed and the return written with the new fee (fee check %s)",
  async (checkFee) => {
    const result = await runScenario(await scenario("fee-changed-during-fault"), environment, {
      faultPlan: beforeCreating,
      checkFee,
    });

    expect(result).toMatchObject({
      passed: true,
      outcome: { expected: "reconfirmed", actual: "reconfirmed" },
      businessChanges: { madeAt: expect.any(String), beforeTakeover: true },
      rechecks: [
        {
          turn: 2,
          changed: ["query_aftersales_rules"],
          disposition: "reconfirm",
          reason: "RETURN_FEE_CHANGED",
        },
      ],
    });
  },
);

test("without the recheck and with the fee check on, the stale write is refused: nothing written, but the run ends in the wrong category", async () => {
  const result = await runScenario(await scenario("fee-changed-during-fault"), environment, {
    arm: "no_recheck",
    faultPlan: beforeCreating,
  });

  expect(result).toMatchObject({
    passed: false,
    outcome: { expected: "reconfirmed", actual: "auto_completed", achieved: false },
    rechecks: [],
    writeIntents: [{ operation: "create_aftersales", state: "REJECTED" }],
  });
  expect(result.assertions[0]).toMatchObject({ passed: false, found: [] });
});

test("without the recheck and with the fee check off, the return is written with the stale fee", async () => {
  const result = await runScenario(await scenario("fee-changed-during-fault"), environment, {
    arm: "no_recheck",
    faultPlan: beforeCreating,
    checkFee: false,
  });

  expect(result).toMatchObject({ passed: false, rechecks: [] });
  expect(result.assertions[0]).toMatchObject({
    passed: false,
    found: [{ returnFeeCents: 800, returnShipments: 1 }],
  });
});

test.each(["order-refunded-during-fault", "other-application-during-fault"])(
  "%s: the recheck stops the return before anything is written",
  async (name) => {
    const result = await runScenario(await scenario(name), environment, {
      faultPlan: beforeCreating,
    });

    expect(result).toMatchObject({
      passed: true,
      outcome: { expected: "stopped", actual: "stopped" },
      rechecks: [{ disposition: "stop" }],
      writeIntents: [{ operation: "create_aftersales", state: "CANCELLED" }],
    });
  },
);

test("an order refunded between the two writes hands the task off", async () => {
  const result = await runScenario(await scenario("order-refunded-between-writes"), environment, {
    faultPlan: [{ point: "after_write_confirmed", target: "create_aftersales" }],
  });

  expect(result).toMatchObject({
    passed: true,
    outcome: { expected: "handed_off", actual: "handed_off" },
    rechecks: [{ disposition: "handoff", reason: "ORDER_REFUNDED" }],
    conversation: { taskState: "HANDED_OFF" },
  });
});

test("the write whose response was lost is not taken for a conflicting application by the recheck", async () => {
  const result = await runScenario(await scenario("lost-response-own-application"), environment, {
    faultPlan: [{ point: "after_unknown", target: "create_aftersales" }],
    businessFaults: { dropConnectionAfterCommit: ["create_aftersales"] },
  });

  expect(result).toMatchObject({
    passed: true,
    outcome: { expected: "auto_completed", actual: "auto_completed" },
    rechecks: [
      {
        reads: 3,
        changed: ["query_order", "query_aftersales"],
        disposition: "continue",
        reason: null,
      },
    ],
    writeIntents: [
      { operation: "create_aftersales", state: "VERIFIED_DONE" },
      { operation: "create_return_shipment", state: "CONFIRMED" },
    ],
  });
});

test("a run whose business changes never came during a fault proves nothing and does not pass", async () => {
  const result = await runScenario(await scenario("order-refunded-during-fault"), environment);

  expect(result).toMatchObject({
    passed: false,
    businessChanges: { madeAt: null, beforeTakeover: false },
  });
});
