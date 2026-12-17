import { join } from "node:path";
import { bailianBaseUrl } from "@reckon/kernel";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { loadRecordingFile, loadScenario, runScenario, type Scenario } from "./index.ts";
import { type StackUnderTest, startStackUnderTest } from "./test-support.ts";

let stack: StackUnderTest;

beforeAll(async () => {
  stack = await startStackUnderTest();
});

afterAll(async () => {
  await stack.close();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const recorded = "dev-complete-info-one-line-1";
const scenarioPath = join(import.meta.dirname, `../scenarios/dev/${recorded}.json`);
const recordingPath = join(import.meta.dirname, `../recordings/dev/${recorded}.json`);

function modelRequestsSent(fetchSpy: { mock: { calls: unknown[][] } }): unknown[] {
  return fetchSpy.mock.calls.filter(([input]) => String(input).startsWith(bailianBaseUrl));
}

async function replay(scenario: Scenario) {
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  const result = await runScenario(scenario, stack.environment, {
    model: { kind: "replay", recording: await loadRecordingFile(recordingPath) },
  });
  return { result, modelRequests: modelRequestsSent(fetchSpy) };
}

test("the committed recording replays its dev scenario offline to the end: every model request hits the recording", async () => {
  const scenario = await loadScenario(scenarioPath);
  const recording = await loadRecordingFile(recordingPath);

  const { result, modelRequests } = await replay(scenario);

  expect(result).toMatchObject({
    voided: null,
    passed: true,
    outcome: { expected: "auto_completed", actual: "auto_completed", achieved: true },
    conversation: { ended: "script_completed", taskState: "CLOSED" },
    modelUsage: { modelCalls: recording.calls.length },
  });
  expect(modelRequests).toEqual([]);
});

test("a customer message the recording never saw voids the replay at its first model call: the task closes with no reply, no handoff and no request to a real model", async () => {
  const scenario = await loadScenario(scenarioPath);
  const [opening = "", ...rest] = scenario.simulatedUser.messages;
  const reworded = {
    ...scenario,
    simulatedUser: { ...scenario.simulatedUser, messages: [`${opening} 谢谢。`, ...rest] },
  };

  const { result, modelRequests } = await replay(reworded);

  expect(result).toMatchObject({
    voided: { turn: 1, modelCall: 1 },
    passed: false,
    outcome: { actual: null, achieved: false },
    conversation: { ended: "task_ended", taskState: "CLOSED" },
    handoff: null,
    modelUsage: { modelCalls: 0 },
  });
  expect(result.conversation.messages.map((message) => message.role)).toEqual(["customer"]);
  expect(modelRequests).toEqual([]);
});

test("business data the recording never saw voids the replay at the model call that first reads it", async () => {
  const scenario = await loadScenario(scenarioPath);
  const [order, ...others] = scenario.business.orders;
  if (order === undefined) {
    throw new Error(`${recorded} has no order`);
  }
  const later = { ...order, deliveredDaysAgo: order.deliveredDaysAgo - 1 };
  const shifted = { ...scenario, business: { ...scenario.business, orders: [later, ...others] } };

  const { result } = await replay(shifted);

  expect(result).toMatchObject({
    voided: { turn: 1, modelCall: 2 },
    conversation: { taskState: "CLOSED" },
    handoff: null,
  });
});
