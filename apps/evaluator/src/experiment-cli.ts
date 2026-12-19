import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  exportExperiment,
  type FaultCondition,
  failureCategoriesOf,
  faultConditions,
  runModelKinds,
} from "@reckon/experiment";
import { type Arm, apiKeyVariable, arms } from "@reckon/kernel";
import { z } from "zod";
import { freePort, runCommand } from "./compose-project.ts";
import { scenarioSets } from "./dataset.ts";
import {
  leaseOfSweep,
  leaseSweepArm,
  leaseSweepConditions,
  leaseSweepSeconds,
  loadExperimentScenarios,
  planExperiment,
  planLeaseSweep,
} from "./experiment-plan.ts";
import {
  committedRecordingOf,
  type ExperimentEnvironment,
  missingRecordings,
  runExperiment,
} from "./experiment-runner.ts";
import {
  defaultFreezeOptions,
  describeFreezeChange,
  type FreezeCheck,
  verifyFreeze,
  verifyFreezeInFreshProcess,
} from "./freeze.ts";
import { resultTable } from "./result-table.ts";
import { connectToStack, type StackConnection } from "./stack-environment.ts";

const usage = `Usage: pnpm experiment:run [--set test|dev] [--model replay|scripted|real]
  [--repetitions <n>] [--condition <condition>]... [--arm <arm>]... [--scenario <name>]...
  [--stacks <n>] [--project <name>] [--shuffle-seed <n>] [--name <text>] [--out <dir>] [--down]
  [--lease-sweep]
Starts the experiment stack(s), runs the matrix, records every run in the first stack's
execution database and writes the result table to <out>/<experiment id>.{json,md}.
The first stack keeps running so its task API serves GET /experiments/<id>, unless --down.
--lease-sweep runs the lease sweep instead of the matrix: ${leaseSweepArm} under
${leaseSweepConditions.join(" and ")} at leases of ${leaseSweepSeconds
  .map((seconds) => {
    const { heartbeatIntervalMs } = leaseOfSweep(seconds);
    return `${seconds} s (heartbeat ${heartbeatIntervalMs} ms)`;
  })
  .join(", ")}; it takes no --condition or --arm.
Conditions: ${faultConditions.join(", ")}
Arms: ${arms.join(", ")}`;

function fail(message: string): never {
  console.error(`${message}\n${usage}`);
  process.exit(2);
}

function parseCommandLine() {
  return parseArgs({
    options: {
      set: { type: "string", default: "test" },
      model: { type: "string", default: "replay" },
      repetitions: { type: "string", default: "1" },
      condition: { type: "string", multiple: true },
      arm: { type: "string", multiple: true },
      scenario: { type: "string", multiple: true },
      stacks: { type: "string", default: "1" },
      project: { type: "string" },
      "shuffle-seed": { type: "string" },
      name: { type: "string" },
      out: { type: "string", default: "experiment-results" },
      down: { type: "boolean", default: false },
      "lease-sweep": { type: "boolean", default: false },
    },
  });
}

let args: ReturnType<typeof parseCommandLine>;
try {
  args = parseCommandLine();
} catch (error) {
  fail(String(error));
}
const { values } = args;

function parsed<T extends z.ZodType>(schema: T, value: unknown, flag: string): z.output<T> {
  const result = schema.safeParse(value);
  return result.success ? result.data : fail(`Invalid ${flag}: ${String(value)}.`);
}

const positive = z.coerce.number().int().positive();
const set = parsed(z.enum(Object.keys(scenarioSets) as ["dev", "test"]), values.set, "--set");
const model = parsed(z.enum(runModelKinds), values.model, "--model");
const repetitions = parsed(positive, values.repetitions, "--repetitions");
const stackCount = parsed(positive, values.stacks, "--stacks");
const conditions: FaultCondition[] | undefined = values.condition?.map((condition) =>
  parsed(z.enum(faultConditions), condition, "--condition"),
);
const chosenArms: Arm[] | undefined = values.arm?.map((arm) => parsed(z.enum(arms), arm, "--arm"));
const shuffleSeed =
  values["shuffle-seed"] === undefined
    ? undefined
    : parsed(z.coerce.number().int().nonnegative(), values["shuffle-seed"], "--shuffle-seed");

const sweepingLeases = values["lease-sweep"] === true;
if (sweepingLeases && (conditions !== undefined || chosenArms !== undefined)) {
  fail("--lease-sweep fixes its own conditions and arm, so it takes no --condition or --arm.");
}

if (model === "real" && !process.env[apiKeyVariable]) {
  fail(`--model real needs ${apiKeyVariable} in the environment.`);
}
function printedFreezeChanges(check: FreezeCheck): boolean {
  if (!check.frozen || check.changes.length === 0) {
    return false;
  }
  for (const change of check.changes) {
    console.error(`Changed since the freeze: ${describeFreezeChange(change)}`);
  }
  return true;
}

let frozenAtStart = false;
if (set === "test") {
  const check = await verifyFreeze(defaultFreezeOptions());
  if (printedFreezeChanges(check)) {
    fail("Refusing to run the frozen test set: freeze again (and re-record) first.");
  }
  frozenAtStart = check.frozen;
}

const experimentScenarios = await loadExperimentScenarios(set);
const narrowing = {
  model,
  repetitions,
  ...(values.scenario === undefined ? {} : { scenarios: values.scenario }),
  ...(shuffleSeed === undefined ? {} : { shuffleSeed }),
};
const plan = sweepingLeases
  ? planLeaseSweep(experimentScenarios, narrowing)
  : planExperiment(experimentScenarios, {
      ...narrowing,
      ...(conditions === undefined ? {} : { conditions }),
      ...(chosenArms === undefined ? {} : { arms: chosenArms }),
    });
if (plan.length === 0) {
  fail("The filters leave no run to make.");
}
const missing = await missingRecordings(plan);
if (missing.length > 0) {
  fail(`No committed recording to replay for: ${missing.join(", ")}.`);
}

const id = randomBytes(4).toString("hex");
const imageTag = process.env.APP_IMAGE_TAG ?? `experiment-${id}`;
const primaryProject = values.project ?? `reckon-experiment-${id}`;

interface Stack {
  project: string;
  env: NodeJS.ProcessEnv;
}

async function portsOf(primary: boolean): Promise<NodeJS.ProcessEnv> {
  const port = async (name: string) =>
    (primary ? process.env[name] : undefined) ?? String(await freePort());
  return {
    POSTGRES_PORT: await port("POSTGRES_PORT"),
    API_PORT: await port("API_PORT"),
    BUSINESS_MOCK_PORT: await port("BUSINESS_MOCK_PORT"),
    WEB_PORT: await port("WEB_PORT"),
  };
}

const stacks: Stack[] = [];
for (let k = 1; k <= stackCount; k += 1) {
  stacks.push({
    project: k === 1 ? primaryProject : `${primaryProject}-${k}`,
    env: { ...process.env, APP_IMAGE_TAG: imageTag, ...(await portsOf(k === 1)) },
  });
}

function compose(stack: Stack, ...command: string[]): Promise<void> {
  return runCommand(
    "docker",
    ["compose", "-p", stack.project, "--profile", "experiment", ...command],
    stack.env,
  );
}

async function tearDown(stack: Stack): Promise<void> {
  console.log(`Tearing down ${stack.project}`);
  await compose(stack, "down", "--volumes", "--remove-orphans").catch((error: unknown) =>
    console.error(error),
  );
}

let refused = false;
const removingEverything = () => values.down || refused;
const keptRunning = (stack: Stack) => stack === stacks[0] && !removingEverything();
let tornDown: Promise<void> | undefined;
function tearDownAll(): Promise<void> {
  tornDown ??= (async () => {
    for (const stack of stacks.filter((candidate) => !keptRunning(candidate))) {
      await tearDown(stack);
    }
    if (removingEverything() && process.env.APP_IMAGE_TAG === undefined) {
      await runCommand("docker", ["image", "rm", `reckon-app:${imageTag}`], process.env).catch(
        (error: unknown) => console.error(error),
      );
    }
  })();
  return tornDown;
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void tearDownAll().then(() => process.exit(130));
  });
}

const name =
  values.name ??
  `${sweepingLeases ? "lease sweep, " : ""}${model} ${set} set, ${repetitions} repetition${repetitions > 1 ? "s" : ""}`;
const connections: StackConnection[] = [];
try {
  console.log(
    `Running ${plan.length} runs on ${stacks.length} stack(s), image reckon-app:${imageTag}`,
  );
  for (const [k, stack] of stacks.entries()) {
    console.log(
      `Starting ${stack.project} (api ${stack.env.API_PORT}, postgres ${stack.env.POSTGRES_PORT})`,
    );
    await compose(stack, "up", ...(k === 0 ? ["--build"] : []), "--detach", "--wait");
    connections.push(connectToStack(stack.env));
  }
  const environments: ExperimentEnvironment[] = connections.map((connection, k) => ({
    name: stacks[k]?.project ?? `stack-${k + 1}`,
    environment: connection.environment,
  }));
  const [results] = connections;
  if (results === undefined) {
    throw new Error("No stack to record results in");
  }
  if (
    frozenAtStart &&
    printedFreezeChanges(await verifyFreezeInFreshProcess(defaultFreezeOptions()))
  ) {
    console.error(
      "Refusing to run the frozen test set: it, the prompt or the tool definitions changed while the stacks were built, so the image may not be what was frozen. Freeze again (and re-record) first.",
    );
    refused = true;
  } else {
    const { experimentId } = await runExperiment({
      name,
      settings: {
        set,
        model,
        repetitions,
        stacks: stacks.map((stack) => stack.project),
        leaseSweep: sweepingLeases,
        conditions: sweepingLeases ? leaseSweepConditions : (conditions ?? "all"),
        arms: sweepingLeases ? [leaseSweepArm] : (chosenArms ?? "all"),
        scenarios: values.scenario ?? "all",
        shuffleSeed: shuffleSeed ?? null,
        imageTag,
      },
      plan,
      environments,
      resultsDb: results.environment.executionDb,
      recordingOf: committedRecordingOf,
      onRun: ({ index, total, environment, run, record }) => {
        const failures = failureCategoriesOf(record);
        const verdict =
          record.voided !== null
            ? "VOIDED"
            : failures.length === 0
              ? "ok"
              : `FAIL ${failures.join(", ")}${record.runError === null ? "" : `: ${record.runError}`}`;
        const lease = run.options.lease === undefined ? "" : ` lease ${run.options.lease.seconds}s`;
        console.log(
          `[${index + 1}/${total}] ${environment}: ${run.condition}${lease} ${run.arm} ${run.businessMode.idempotency}/${run.businessMode.feeCheck ? "fee-on" : "fee-off"} ${run.scenario.name} #${run.repetition} ${verdict} (${(record.durationMs / 1000).toFixed(1)} s)`,
        );
      },
    });
    const exported = await exportExperiment(results.environment.executionDb, experimentId);
    if (exported === undefined) {
      throw new Error(`Experiment ${experimentId} was recorded but cannot be exported`);
    }
    const out = resolve(values.out);
    await mkdir(out, { recursive: true });
    const table = resultTable(exported);
    await writeFile(join(out, `${experimentId}.json`), `${JSON.stringify(exported, null, 2)}\n`);
    await writeFile(join(out, `${experimentId}.md`), table);
    console.log(`\n${table}`);
    console.log(
      `Wrote ${join(out, `${experimentId}.md`)} and ${join(out, `${experimentId}.json`)}`,
    );
    const [primary] = stacks;
    if (primary !== undefined && keptRunning(primary)) {
      console.log(
        `Results served at http://localhost:${primary.env.API_PORT}/experiments/${experimentId}\n` +
          `Tear down with: docker compose -p ${primary.project} --profile experiment down -v && docker image rm reckon-app:${imageTag}`,
      );
    }
  }
} finally {
  await Promise.all(connections.map((connection) => connection.close()));
  await tearDownAll();
}
if (refused) {
  process.exit(1);
}
