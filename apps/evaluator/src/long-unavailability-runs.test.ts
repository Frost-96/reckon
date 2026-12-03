import { join } from "node:path";
import { getRun } from "@reckon/kernel";
import { afterAll, beforeAll, expect, test } from "vitest";
import { loadScenario, runScenario, type ScenarioEnvironment } from "./index.ts";
import { type StackUnderTest, startStackUnderTest } from "./test-support.ts";

// Condition "长时间不可用": the business service turns writes away for hours of business time.
// The task waits for it without holding an executor, the customer told once, and the scheduler
// probes it with backoff: a 3-hour outage is waited out and the return completes, a 7-hour one
// outlasts the longest wait (6 hours) and the task goes to a human. A logical clock 3600 times
// real time (ADR 0002) makes the hours seconds; leases stay on real time.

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
const hours = (n: number) => n * 60 * 60_000;
const clockRate = 3600;

function outage(durationHours: number) {
  return { unavailability: { scope: "writes" as const, durationMs: hours(durationHours) } };
}

function noticesIn(messages: { payload: { kind: string } | null }[]): number {
  return messages.filter((message) => message.payload?.kind === "waiting_external").length;
}

test.each(["call_checkpoint", "turn_rerun"] as const)(
  "writes turned away for 3 hours of business time: the task waits it out and the return is written once (%s)",
  async (arm) => {
    const scenario = await loadScenario(returnOneKettle);
    const started = Date.now();

    const result = await runScenario(scenario, environment, {
      arm,
      clockRate,
      businessFaults: outage(3),
    });

    expect(result).toMatchObject({
      passed: true,
      outcome: { actual: "auto_completed" },
      conversation: { ended: "script_completed", taskState: "CLOSED" },
      businessFaults: [{ mode: "unavailability", hit: true }],
      writeIntents: [
        { operation: "create_aftersales", state: "CONFIRMED" },
        { operation: "create_return_shipment", state: "CONFIRMED" },
      ],
    });
    expect(noticesIn(result.conversation.messages)).toBe(1);
    // Three business hours took seconds, not hours.
    expect(Date.now() - started).toBeLessThan(30_000);
    const run = await getRun(environment.executionDb, result.runId);
    expect(run?.config.clock?.rate).toBe(clockRate);
    expect(run?.config.businessService).toMatchObject({ clock: run?.config.clock });
  },
  30_000,
);

test.each(["call_checkpoint", "turn_rerun"] as const)(
  "writes turned away for 7 hours of business time: past the 6-hour longest wait the task goes to a human, nothing written (%s)",
  async (arm) => {
    const loaded = await loadScenario(returnOneKettle);
    const scenario = {
      ...loaded,
      expected: {
        outcome: "handed_off" as const,
        business: [
          {
            kind: "aftersales" as const,
            orderId: "O1",
            lineId: "L1",
            includeSeeded: true,
            count: 0,
          },
        ],
      },
    };

    const result = await runScenario(scenario, environment, {
      arm,
      clockRate,
      businessFaults: outage(7),
    });

    expect(result).toMatchObject({
      passed: true,
      outcome: { actual: "handed_off" },
      conversation: { ended: "task_ended", taskState: "HANDED_OFF" },
      writeIntents: [{ operation: "create_aftersales", state: "PREPARED" }],
      handoff: {
        consistent: true,
        info: { reason: "EXTERNAL_WAIT_EXCEEDED", trigger: "RETRIES_EXHAUSTED" },
      },
    });
    expect(noticesIn(result.conversation.messages)).toBe(1);
  },
  30_000,
);

test("handoff_on_failure does not wait: once the retries run out the task goes to a human, the customer never told of a wait", async () => {
  const loaded = await loadScenario(returnOneKettle);
  const scenario = {
    ...loaded,
    expected: {
      outcome: "handed_off" as const,
      business: [
        { kind: "aftersales" as const, orderId: "O1", lineId: "L1", includeSeeded: true, count: 0 },
      ],
    },
  };

  const result = await runScenario(scenario, environment, {
    arm: "handoff_on_failure",
    clockRate,
    businessFaults: outage(3),
  });

  expect(result).toMatchObject({
    passed: true,
    handoff: { info: { reason: "RETRIES_EXHAUSTED", trigger: "RETRIES_EXHAUSTED" } },
  });
  expect(noticesIn(result.conversation.messages)).toBe(0);
});
