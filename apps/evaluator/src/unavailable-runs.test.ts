import { join } from "node:path";
import { getRun } from "@reckon/kernel";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  generateDataset,
  loadScenario,
  parseScenario,
  runScenario,
  type ScenarioEnvironment,
} from "./index.ts";
import { type StackUnderTest, startStackUnderTest } from "./test-support.ts";

// Condition "短暂超时或不可用": the business service is briefly unavailable or slow, and the
// bounded retry policy, the same for every arm, rides it out: handoff_on_failure (arm C) hands
// off only once the retries run out, so here it completes like the others.
const arms = ["call_checkpoint", "turn_rerun", "handoff_on_failure"] as const;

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

// Scaled down with the in-process stack's half-second lease.
const retryPolicy = { maxAttempts: 4, initialBackoffMs: 100, requestTimeoutMs: 300 };

test.each(arms)(
  "with writes turned away for a moment, the return is resent until taken and written exactly once (%s)",
  async (arm) => {
    const scenario = await loadScenario(returnOneKettle);

    const result = await runScenario(scenario, environment, {
      arm,
      retryPolicy,
      businessFaults: { unavailability: { scope: "writes", durationMs: 250 } },
    });

    expect(result).toMatchObject({
      arm,
      passed: true,
      outcome: { expected: "auto_completed", actual: "auto_completed", achieved: true },
      conversation: { ended: "script_completed", taskState: "CLOSED" },
      businessFaults: [
        {
          mode: "unavailability",
          setting: { scope: "writes", durationMs: 250 },
          hit: true,
          openedAt: expect.any(String),
        },
      ],
    });
    expect(result.assertions).toMatchObject([
      { passed: true, found: [{ quantity: 1, returnShipments: 1 }] },
      { passed: true, found: [] },
    ]);
    // The run's record says how the business service was set up for it (story 59).
    expect((await getRun(environment.executionDb, result.runId))?.config.businessService).toEqual({
      idempotencyMode: "key",
      checkFee: true,
      processingDelayMs: 0,
      clock: null,
      unavailability: { scope: "writes", durationMs: 250 },
      responseDelay: null,
      dropConnectionAfterCommit: [],
    });
  },
);

const readFaults = [
  ["turned away", { unavailability: { scope: "reads", durationMs: 250 } }],
  // Each slow answer would come long after the 300 ms timeout.
  ["answered too slowly", { responseDelay: { scope: "reads", delayMs: 5_000, durationMs: 250 } }],
] as const;

test.each(arms.flatMap((arm) => readFaults.map(([how, faults]) => [how, arm, faults] as const)))(
  "with reads %s for a moment, every lookup is made again and the run completes (%s)",
  async (_, arm, businessFaults) => {
    const scenario = await loadScenario(returnOneKettle);

    const result = await runScenario(scenario, environment, { arm, retryPolicy, businessFaults });

    expect(result).toMatchObject({
      arm,
      passed: true,
      outcome: { actual: "auto_completed" },
      businessFaults: [{ hit: true }],
    });
    expect(result.assertions.every((assertion) => assertion.passed)).toBe(true);
  },
);

test("a run its business fault never reached does not pass, though everything else holds", async () => {
  // The customer may not return anything here, so the agent never writes.
  const [expired] = generateDataset().dev.filter(({ variant }) => variant === "window-expired");
  const scenario = parseScenario(expired?.scenario);

  const result = await runScenario(scenario, environment, {
    retryPolicy,
    businessFaults: { unavailability: { scope: "writes", durationMs: 250 } },
  });

  expect(result).toMatchObject({
    passed: false,
    outcome: { actual: "auto_completed", achieved: true },
    businessFaults: [{ mode: "unavailability", hit: false, openedAt: null }],
  });
  expect(result.assertions.every((assertion) => assertion.passed)).toBe(true);
});
