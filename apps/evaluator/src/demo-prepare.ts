import { markDemoRun } from "@reckon/kernel";
import { taskApi } from "./http.ts";
import { prepareRun, type ScenarioEnvironment } from "./run-scenario.ts";
import type { Scenario } from "./scenario.ts";

export interface PreparedDemo {
  runId: string;
  taskId: string;
}

export async function prepareDemo(
  scenario: Scenario,
  environment: ScenarioEnvironment,
): Promise<PreparedDemo> {
  const { run } = await prepareRun(scenario, environment);
  await markDemoRun(environment.executionDb, run.id);
  const task = await taskApi(environment.taskApiUrl).createTask({
    customerId: scenario.simulatedUser.customerId,
    runId: run.id,
  });
  return { runId: run.id, taskId: task.id };
}
