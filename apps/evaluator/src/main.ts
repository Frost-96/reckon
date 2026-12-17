import { parseArgs } from "node:util";
import { idempotencyModes, writeEndpoints } from "@reckon/business-mock/schema";
import {
  apiKeyVariable,
  arms,
  faultPointNames,
  type PlannedFault,
  parseFaultPointLabel,
} from "@reckon/kernel";
import { z } from "zod";
import { type BusinessFaults, businessFaultsSchema } from "./business-faults.ts";
import { defaultFreezeOptions, describeFreezeChange, verifyFreezeBeforeRun } from "./freeze.ts";
import { InvalidRecordingError, loadRecordingFile } from "./recording-file.ts";
import { type RunModel, runScenario } from "./run-scenario.ts";
import { InvalidScenarioError, loadScenario } from "./scenario.ts";
import { connectToStack } from "./stack-environment.ts";

const usage = `Usage: pnpm scenario <scenario.json> [--real-model | --replay <recording.json>]
  [--arm <arm>] [--fault <point>[:<target>]]...
  [--stall <point>[:<target>]]...
  [--unavailable <scope>:<durationMs>] [--response-delay <scope>:<delayMs>:<durationMs>]
  [--drop-connection-after-commit <endpoint>]... [--late-commit <endpoint>]...
  [--idempotency key|none] [--fee-check on|off] [--clock-rate <k>] [--watch-stream]
Arms: ${arms.join(", ")}
Fault points: ${faultPointNames.join(", ")}
Scopes: reads, writes, all
Endpoints: ${writeEndpoints.join(", ")}`;

function fail(message: string): never {
  console.error(`${message}\n${usage}`);
  process.exit(2);
}

function parseCommandLine() {
  return parseArgs({
    allowPositionals: true,
    options: {
      arm: { type: "string" },
      fault: { type: "string", multiple: true, default: [] },
      stall: { type: "string", multiple: true, default: [] },
      unavailable: { type: "string" },
      "response-delay": { type: "string" },
      "drop-connection-after-commit": { type: "string", multiple: true, default: [] },
      "late-commit": { type: "string", multiple: true, default: [] },
      idempotency: { type: "string" },
      "fee-check": { type: "string" },
      "clock-rate": { type: "string" },
      "watch-stream": { type: "boolean", default: false },
      "real-model": { type: "boolean", default: false },
      replay: { type: "string" },
    },
  });
}

let args: ReturnType<typeof parseCommandLine>;
try {
  args = parseCommandLine();
} catch (error) {
  fail(String(error));
}
const [path, ...extra] = args.positionals;
if (path === undefined || extra.length > 0) {
  fail("Give exactly one scenario file.");
}
function plannedFault(label: string): PlannedFault {
  try {
    return parseFaultPointLabel(label);
  } catch {
    return fail(`Unknown fault point ${label}.`);
  }
}
const faultPlan: PlannedFault[] = [
  ...args.values.fault.map(plannedFault),
  ...args.values.stall.map((label) => ({ ...plannedFault(label), effect: "stall" as const })),
];
const parsedArm = z.enum(arms).optional().safeParse(args.values.arm);
const arm = parsedArm.success ? parsedArm.data : fail(`Unknown arm ${args.values.arm}.`);
const feeCheck = args.values["fee-check"];
if (feeCheck !== undefined && feeCheck !== "on" && feeCheck !== "off") {
  fail(`--fee-check takes on or off, not ${feeCheck}.`);
}
const parsedIdempotency = z.enum(idempotencyModes).optional().safeParse(args.values.idempotency);
const idempotencyMode = parsedIdempotency.success
  ? parsedIdempotency.data
  : fail(`--idempotency takes ${idempotencyModes.join(" or ")}, not ${args.values.idempotency}.`);
const clockRateFlag = args.values["clock-rate"];
const clockRate = clockRateFlag === undefined ? undefined : Number(clockRateFlag);
if (clockRate !== undefined && !(clockRate >= 1)) {
  fail(`--clock-rate takes a number of at least 1, not ${clockRateFlag}.`);
}

function businessFaultsOf(
  unavailable: string | undefined,
  responseDelay: string | undefined,
  droppedEndpoints: string[],
  lateEndpoints: string[],
): BusinessFaults {
  const fields = (flag: string) => {
    const [scope, ...numbers] = flag.split(":");
    return { scope, numbers: numbers.map(Number) };
  };
  const faults: Record<string, unknown> = {};
  if (unavailable !== undefined) {
    const { scope, numbers } = fields(unavailable);
    faults.unavailability = { scope, durationMs: numbers[0] };
  }
  if (responseDelay !== undefined) {
    const { scope, numbers } = fields(responseDelay);
    faults.responseDelay = { scope, delayMs: numbers[0], durationMs: numbers[1] };
  }
  if (droppedEndpoints.length > 0) {
    faults.dropConnectionAfterCommit = droppedEndpoints;
  }
  if (lateEndpoints.length > 0) {
    faults.lateCommit = lateEndpoints;
  }
  const parsed = businessFaultsSchema.safeParse(faults);
  return parsed.success ? parsed.data : fail(`Invalid business fault: ${parsed.error.message}`);
}
const businessFaults = businessFaultsOf(
  args.values.unavailable,
  args.values["response-delay"],
  args.values["drop-connection-after-commit"],
  args.values["late-commit"],
);

let scenario: Awaited<ReturnType<typeof loadScenario>>;
try {
  scenario = await loadScenario(path);
} catch (error) {
  console.error(error instanceof InvalidScenarioError ? error.message : error);
  process.exit(2);
}

const frozenChanges = await verifyFreezeBeforeRun(path, defaultFreezeOptions());
if (frozenChanges.length > 0) {
  for (const change of frozenChanges) {
    console.error(`Changed since the freeze: ${describeFreezeChange(change)}`);
  }
  console.error("Refusing to run a frozen test scenario: freeze again (and re-record) first.");
  process.exit(2);
}

async function chosenModel(): Promise<RunModel | undefined> {
  const { "real-model": real, replay } = args.values;
  if (real && replay !== undefined) {
    return fail("Give --real-model or --replay, not both.");
  }
  if (real) {
    if (!process.env[apiKeyVariable]) {
      return fail(`--real-model needs ${apiKeyVariable} in the environment.`);
    }
    return { kind: "real" };
  }
  if (replay === undefined) {
    return undefined;
  }
  try {
    return { kind: "replay", recording: await loadRecordingFile(replay) };
  } catch (error) {
    return fail(error instanceof InvalidRecordingError ? error.message : String(error));
  }
}
const model = await chosenModel();

const stack = connectToStack();
try {
  const result = await runScenario(scenario, stack.environment, {
    ...(model === undefined ? {} : { model }),
    faultPlan,
    businessFaults,
    watchStream: args.values["watch-stream"],
    ...(feeCheck === undefined ? {} : { checkFee: feeCheck === "on" }),
    ...(idempotencyMode === undefined ? {} : { idempotencyMode }),
    ...(arm === undefined ? {} : { arm }),
    ...(clockRate === undefined ? {} : { clockRate }),
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.voided !== null) {
    const { turn, modelCall } = result.voided;
    console.error(`作废：回放在第 ${turn} 轮第 ${modelCall} 次模型调用偏离录制，不判终态类别。`);
  }
  process.exitCode = result.voided !== null ? 3 : result.passed ? 0 : 1;
} finally {
  await stack.close();
}
