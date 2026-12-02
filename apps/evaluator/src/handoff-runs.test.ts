import { join } from "node:path";
import type { PlannedFault } from "@reckon/kernel";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  type BusinessFaults,
  loadScenario,
  runScenario,
  type Scenario,
  type ScenarioEnvironment,
} from "./index.ts";
import { type StackUnderTest, startStackUnderTest } from "./test-support.ts";

// Arm C (故障即转人工) under the test seam A conditions: whatever fails, the run ends handed off,
// and the handoff information tells what the business database holds.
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

// The scenario's run ends with a human: the return written as far as it got, the mug untouched.
async function handedOffAfter(written: "nothing" | "aftersales" | "both"): Promise<Scenario> {
  const scenario = await loadScenario(returnOneKettle);
  const kettle =
    written === "nothing"
      ? { count: 0 }
      : { count: 1, quantity: 1, returnShipment: written === "both" };
  return {
    ...scenario,
    expected: {
      outcome: "handed_off",
      business: [
        { kind: "aftersales", orderId: "O1", lineId: "L1", includeSeeded: true, ...kettle },
        { kind: "aftersales", orderId: "O1", lineId: "L2", includeSeeded: true, count: 0 },
      ],
    },
  };
}

const recovery = {
  detectionMs: expect.any(Number),
  claimMs: expect.any(Number),
  rebuildMs: expect.any(Number),
  // Here: rebuilt -> handed off.
  resumeMs: expect.any(Number),
};

const crashes: [string, PlannedFault, "nothing" | "aftersales" | "both", string[]][] = [
  ["after a read", { point: "after_read_before_checkpoint", target: "query_order" }, "nothing", []],
  [
    "between the two writes",
    { point: "after_write_confirmed", target: "create_aftersales" },
    "aftersales",
    ["CONFIRMED"],
  ],
];

test.each(crashes)(
  "the executor dies %s: the peer hands the task off without going on, and the handoff matches the business database",
  async (_, fault, written, states) => {
    const scenario = await handedOffAfter(written);

    const result = await runScenario(scenario, environment, {
      arm: "handoff_on_failure",
      faultPlan: [fault],
    });

    expect(result).toMatchObject({
      arm: "handoff_on_failure",
      passed: true,
      outcome: { expected: "handed_off", actual: "handed_off", achieved: true },
      conversation: { ended: "task_ended", taskState: "HANDED_OFF" },
      faults: [{ fired: true, recovery }],
      handoff: {
        consistent: true,
        failures: [],
        info: { reason: "LEASE_EXPIRED", trigger: "LEASE_EXPIRED" },
      },
    });
    expect(result.assertions.every((assertion) => assertion.passed)).toBe(true);
    expect(result.writeIntents.map((intent) => intent.state)).toEqual(states);
    expect(result.handoff?.info.writeIntents.map((intent) => intent.state)).toEqual(states);
  },
);

test("the executor dies after a read: nothing was written, and the handoff says so and what the customer asked for", async () => {
  const result = await runScenario(await handedOffAfter("nothing"), environment, {
    arm: "handoff_on_failure",
    faultPlan: [{ point: "after_read_before_checkpoint", target: "query_order" }],
  });

  expect(result.handoff?.info).toEqual({
    reason: "LEASE_EXPIRED",
    trigger: "LEASE_EXPIRED",
    customerRequest: { messages: ["我想退订单 O1 里的一个电水壶。"], confirmed: null },
    writeIntents: [],
    lastAgentMessage: null,
    nextStep: "尚未向业务系统提交退货：核对顾客的订单与退货资格后，按顾客的诉求办理",
  });
  expect(result.handoff?.summary).toContain("转人工原因：LEASE_EXPIRED");
});

test("the response of the first write is lost: once verification found it written, the task is handed off with the return shipment still to make", async () => {
  const result = await runScenario(await handedOffAfter("aftersales"), environment, {
    arm: "handoff_on_failure",
    businessFaults: { dropConnectionAfterCommit: ["create_aftersales"] },
  });

  expect(result).toMatchObject({
    passed: true,
    outcome: { actual: "handed_off" },
    businessFaults: [{ mode: "dropConnectionAfterCommit", hit: true }],
    handoff: {
      consistent: true,
      info: {
        reason: "WRITE_OUTCOME_UNKNOWN",
        trigger: "WRITE_OUTCOME_UNKNOWN",
        customerRequest: {
          confirmed: {
            tool: "submit_return",
            parameters: { orderId: "O1", lineId: "L1", quantity: 1 },
          },
        },
        writeIntents: [
          {
            operation: "create_aftersales",
            state: "VERIFIED_DONE",
            verification: "done",
            tookEffect: true,
          },
        ],
        lastAgentMessage: "请确认：退订单 O1 的电水壶 1 件，原因“不想要了”，退货运费 8.00 元。",
        nextStep: expect.stringContaining("寄回单尚未生成"),
      },
    },
  });
  expect(result.writeIntents).toEqual([{ operation: "create_aftersales", state: "VERIFIED_DONE" }]);
});

test.each([
  ["create_aftersales", "aftersales", ["VERIFIED_DONE"]],
  ["create_return_shipment", "both", ["CONFIRMED", "VERIFIED_DONE"]],
] as const)(
  "the response of %s is lost and the executor dies: the peer verifies after the deadline, then hands off what the business database holds",
  async (operation, written, states) => {
    const result = await runScenario(await handedOffAfter(written), environment, {
      arm: "handoff_on_failure",
      faultPlan: [{ point: "after_unknown", target: operation }],
      businessFaults: { dropConnectionAfterCommit: [operation] },
    });

    expect(result).toMatchObject({
      passed: true,
      outcome: { actual: "handed_off" },
      faults: [{ fired: true, recovery }],
      handoff: { consistent: true, info: { reason: "LEASE_EXPIRED", trigger: "LEASE_EXPIRED" } },
    });
    expect(result.handoff?.info.writeIntents.map((intent) => intent.state)).toEqual(states);
  },
);

// Scaled down with the in-process stack's half-second lease; the service stays away far longer.
const retryPolicy = { maxAttempts: 2, initialBackoffMs: 100, requestTimeoutMs: 300 };

const outages: [string, BusinessFaults, string[]][] = [
  ["writes", { unavailability: { scope: "writes", durationMs: 60_000 } }, ["PREPARED"]],
  ["reads", { unavailability: { scope: "reads", durationMs: 60_000 } }, []],
];

test.each(outages)(
  "the business service turns %s away through every retry: the task is handed off with nothing written",
  async (_, businessFaults, states) => {
    const result = await runScenario(await handedOffAfter("nothing"), environment, {
      arm: "handoff_on_failure",
      retryPolicy,
      businessFaults,
    });

    expect(result).toMatchObject({
      passed: true,
      outcome: { actual: "handed_off" },
      businessFaults: [{ mode: "unavailability", hit: true }],
      handoff: {
        consistent: true,
        info: { reason: "RETRIES_EXHAUSTED", trigger: "RETRIES_EXHAUSTED" },
      },
    });
    expect(result.handoff?.info.writeIntents.map((intent) => intent.state)).toEqual(states);
  },
);

test("a run that is not handed off has no handoff to judge", async () => {
  const result = await runScenario(await loadScenario(returnOneKettle), environment, {
    arm: "handoff_on_failure",
  });

  expect(result).toMatchObject({
    passed: true,
    outcome: { actual: "auto_completed" },
    handoff: null,
  });
});
