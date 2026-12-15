import { join } from "node:path";
import { getRun, getTask, listUserVisibleMessages } from "@reckon/kernel";
import { afterAll, beforeAll, expect, test } from "vitest";
import { prepareDemo } from "./demo-prepare.ts";
import { loadScenario } from "./scenario.ts";
import { type StackUnderTest, startStackUnderTest } from "./test-support.ts";

let stack: StackUnderTest;

beforeAll(async () => {
  stack = await startStackUnderTest();
});

afterAll(async () => {
  await stack.close();
});

const returnOneKettle = join(import.meta.dirname, "../scenarios/return-one-kettle.json");

test("a demo task waits for the presenter's first message in a demo run of the scenario's script, over the scenario's business data", async () => {
  const scenario = await loadScenario(returnOneKettle);
  const { executionDb, businessMockUrl } = stack.environment;

  const demo = await prepareDemo(scenario, stack.environment);

  const order = await fetch(new URL("/customers/C1/orders/O1", businessMockUrl));
  expect(await order.json()).toMatchObject({
    lines: [
      { id: "L1", productName: "电水壶" },
      { id: "L2", productName: "马克杯" },
    ],
  });
  expect(await getRun(executionDb, demo.runId)).toMatchObject({
    scenario: "return-one-kettle",
    demo: true,
    config: { model: { kind: "scripted", turns: scenario.model.turns } },
  });
  expect(await getTask(executionDb, demo.taskId)).toMatchObject({
    runId: demo.runId,
    customerId: "C1",
    state: "WAITING_USER",
  });
  expect(await listUserVisibleMessages(executionDb, demo.taskId)).toEqual([]);
});
