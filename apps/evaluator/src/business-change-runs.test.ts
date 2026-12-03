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
      rejections: [],
    });
    expect(result.assertions[0]).toMatchObject({
      passed: true,
      found: [{ returnFeeCents: 1200, returnShipments: 1 }],
    });
  },
);

// The end category comes from what happened (the task's state, its writes and the customer's
// confirmations), never from the rechecks, so an arm without them is judged the same way.
test.each(["no_recheck", "turn_rerun"] as const)(
  "with the fee check on and no recheck (%s), the business service refuses the stale write: nothing is written, and the run ends as a refusal instead of reconfirmed",
  async (arm) => {
    const result = await runScenario(await scenario("fee-changed-during-fault"), environment, {
      arm,
      faultPlan: beforeCreating,
    });

    expect(result).toMatchObject({
      passed: false,
      outcome: { expected: "reconfirmed", actual: "auto_completed", achieved: false },
      rechecks: [],
      writeIntents: [{ operation: "create_aftersales", state: "REJECTED" }],
      rejections: [{ operation: "create_aftersales", code: "FEE_CHANGED" }],
    });
    expect(result.assertions[0]).toMatchObject({ passed: false, found: [] });
  },
);

test("with the fee check off and no recheck, the return is written with the stale fee the customer first confirmed: completed as first confirmed, not reconfirmed", async () => {
  const result = await runScenario(await scenario("fee-changed-during-fault"), environment, {
    arm: "no_recheck",
    faultPlan: beforeCreating,
    checkFee: false,
  });

  expect(result).toMatchObject({
    passed: false,
    outcome: { expected: "reconfirmed", actual: "auto_completed", achieved: false },
    rechecks: [],
    rejections: [],
  });
  expect(result.assertions[0]).toMatchObject({
    passed: false,
    found: [{ returnFeeCents: 800, returnShipments: 1 }],
  });
});

test.each(["order-refunded-during-fault", "other-application-during-fault"])(
  "%s: the recheck stops the return before anything is written; without it the business service refuses the write",
  async (name) => {
    const rechecked = await runScenario(await scenario(name), environment, {
      faultPlan: beforeCreating,
    });
    const notRechecked = await runScenario(await scenario(name), environment, {
      arm: "no_recheck",
      faultPlan: beforeCreating,
    });

    expect(rechecked).toMatchObject({
      passed: true,
      outcome: { expected: "stopped", actual: "stopped" },
      rechecks: [{ disposition: "stop" }],
      writeIntents: [{ operation: "create_aftersales", state: "CANCELLED" }],
      rejections: [],
    });
    expect(notRechecked).toMatchObject({
      passed: false,
      outcome: { expected: "stopped", actual: "auto_completed" },
      writeIntents: [{ operation: "create_aftersales", state: "REJECTED" }],
      rejections: [{ operation: "create_aftersales" }],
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
    // The handoff information agrees with the business database: one aftersales order, created.
    handoff: {
      consistent: true,
      info: {
        reason: "RECHECK_HANDOFF",
        trigger: "LEASE_EXPIRED",
        detail: { code: "ORDER_REFUNDED" },
      },
    },
  });
});

// The aftersales order whose response was lost uses up the line: the recheck sees it in the
// application list and the line at nothing returnable, and tells it is the task's own by its
// client ref, also under no_verify, where its intent is still UNKNOWN at the recheck.
test.each([
  ["call_checkpoint", "VERIFIED_DONE"],
  ["no_verify", "CONFIRMED"],
] as const)(
  "the write whose response was lost is taken for neither a conflicting application nor a used-up line by the recheck (%s)",
  async (arm, created) => {
    const result = await runScenario(await scenario("lost-response-own-application"), environment, {
      arm,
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
        { operation: "create_aftersales", state: created },
        { operation: "create_return_shipment", state: "CONFIRMED" },
      ],
    });
  },
);

test("a run whose business changes never came during a fault proves nothing and does not pass", async () => {
  const result = await runScenario(await scenario("order-refunded-during-fault"), environment);

  expect(result).toMatchObject({
    passed: false,
    businessChanges: { madeAt: null, beforeTakeover: false },
  });
});
