import { prepareDemo } from "./demo-prepare.ts";
import { InvalidScenarioError, loadScenario } from "./scenario.ts";
import { connectToStack } from "./stack-environment.ts";

const usage = "Usage: pnpm demo:prepare <scenario.json>";

const [path, ...extra] = process.argv.slice(2);
if (path === undefined || extra.length > 0 || path.startsWith("-")) {
  console.error(`Give exactly one scenario file.\n${usage}`);
  process.exit(2);
}

let scenario: Awaited<ReturnType<typeof loadScenario>>;
try {
  scenario = await loadScenario(path);
} catch (error) {
  console.error(error instanceof InvalidScenarioError ? error.message : error);
  process.exit(2);
}

const webUrl = process.env.WEB_URL ?? `http://localhost:${process.env.WEB_PORT ?? "5173"}`;
const stack = connectToStack();
try {
  const { taskId } = await prepareDemo(scenario, stack.environment);
  const link = new URL(webUrl);
  link.searchParams.set("task", taskId);
  const { messages, answers } = scenario.simulatedUser;
  console.log(`任务：${taskId}`);
  console.log(`工作台：${link.href}`);
  console.log("顾客台词：");
  for (const [index, message] of messages.entries()) {
    console.log(`  ${index + 1}. ${message}`);
  }
  const answered = Object.entries(answers);
  if (answered.length > 0) {
    console.log("追问时的回答：");
    for (const [slot, answer] of answered) {
      const reply = typeof answer === "string" ? answer : `选含“${answer.choose}”的选项`;
      console.log(`  ${slot}：${reply}`);
    }
  }
} finally {
  await stack.close();
}
