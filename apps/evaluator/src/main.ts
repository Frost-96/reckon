import { parseArgs } from "node:util";
import { writeEndpoints } from "@reckon/business-mock/schema";
import { arms, faultPointNames, type PlannedFault, parseFaultPointLabel } from "@reckon/kernel";
import { z } from "zod";
import { type BusinessFaults, businessFaultsSchema } from "./business-faults.ts";
import { defaultFreezeOptions, describeFreezeChange, verifyFreezeBeforeRun } from "./freeze.ts";
import { runScenario } from "./run-scenario.ts";
import { InvalidScenarioError, loadScenario } from "./scenario.ts";
import { connectToStack } from "./stack-environment.ts";

// Runs one scenario against a running experiment stack and prints the result as JSON. Exit code
// 0 when it passed, 1 when it did not, 2 when it could not be run as asked (also: a frozen test
// scenario whose frozen content changed).
// Defaults reach a stack started by `docker compose --profile experiment` with the same port
// variables. Each --fault adds a fault point to the run's fault plan, e.g.
// --fault after_write_confirmed:create_aftersales (point, then optionally the tool or operation).
// --unavailable and --response-delay set the business mock's fault modes for the run, e.g.
// --unavailable writes:2000 (503 for 2 s from the first write) or --response-delay reads:5000:2000
// (reads arriving within 2 s of the first one are answered 5 s late). Each
// --drop-connection-after-commit <endpoint> makes the next committed write to that endpoint lose
// its response, e.g. create_aftersales.
// --watch-stream follows the task's event stream as the customer's client would and reports the
// drafts it showed; the run then passes only if the view ended as the written conversation.
// --arm picks how the run recovers (default call_checkpoint).
// --clock-rate k runs business time k times real time from the run's start (ADR 0002), for the
// executors and the business mock alike, e.g. --unavailable writes:10800000 --clock-rate 360 for
// 3 hours of unavailability in 30 s. Leases stay on real time.
// --fee-check off turns the business mock's fee check off (ADR 0006): with it off, a recheck is
// the only defence against a return fee changed during a fault (the scenario's
// businessChangesDuringFault, made once the first planned fault has fired).

const usage = `Usage: pnpm scenario <scenario.json> [--arm <arm>] [--fault <point>[:<target>]]...
  [--unavailable <scope>:<durationMs>] [--response-delay <scope>:<delayMs>:<durationMs>]
  [--drop-connection-after-commit <endpoint>]... [--fee-check on|off] [--clock-rate <k>]
  [--watch-stream]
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
      unavailable: { type: "string" },
      "response-delay": { type: "string" },
      "drop-connection-after-commit": { type: "string", multiple: true, default: [] },
      "fee-check": { type: "string" },
      "clock-rate": { type: "string" },
      "watch-stream": { type: "boolean", default: false },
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
const faultPlan: PlannedFault[] = args.values.fault.map((label) => {
  try {
    return parseFaultPointLabel(label);
  } catch {
    return fail(`Unknown fault point ${label}.`);
  }
});
const parsedArm = z.enum(arms).optional().safeParse(args.values.arm);
const arm = parsedArm.success ? parsedArm.data : fail(`Unknown arm ${args.values.arm}.`);
const feeCheck = args.values["fee-check"];
if (feeCheck !== undefined && feeCheck !== "on" && feeCheck !== "off") {
  fail(`--fee-check takes on or off, not ${feeCheck}.`);
}
const clockRateFlag = args.values["clock-rate"];
const clockRate = clockRateFlag === undefined ? undefined : Number(clockRateFlag);
if (clockRate !== undefined && !(clockRate >= 1)) {
  fail(`--clock-rate takes a number of at least 1, not ${clockRateFlag}.`);
}

// Each flag is colon-separated numbers after the scope.
function businessFaultsOf(
  unavailable: string | undefined,
  responseDelay: string | undefined,
  droppedEndpoints: string[],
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
  const parsed = businessFaultsSchema.safeParse(faults);
  return parsed.success ? parsed.data : fail(`Invalid business fault: ${parsed.error.message}`);
}
const businessFaults = businessFaultsOf(
  args.values.unavailable,
  args.values["response-delay"],
  args.values["drop-connection-after-commit"],
);

let scenario: Awaited<ReturnType<typeof loadScenario>>;
try {
  scenario = await loadScenario(path);
} catch (error) {
  console.error(error instanceof InvalidScenarioError ? error.message : error);
  process.exit(2);
}

// A frozen test scenario is not run once anything frozen has changed.
const frozenChanges = await verifyFreezeBeforeRun(path, defaultFreezeOptions());
if (frozenChanges.length > 0) {
  for (const change of frozenChanges) {
    console.error(`Changed since the freeze: ${describeFreezeChange(change)}`);
  }
  console.error("Refusing to run a frozen test scenario: freeze again (and re-record) first.");
  process.exit(2);
}

const stack = connectToStack();
try {
  const result = await runScenario(scenario, stack.environment, {
    faultPlan,
    businessFaults,
    watchStream: args.values["watch-stream"],
    ...(feeCheck === undefined ? {} : { checkFee: feeCheck === "on" }),
    ...(arm === undefined ? {} : { arm }),
    ...(clockRate === undefined ? {} : { clockRate }),
  });
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.passed ? 0 : 1;
} finally {
  await stack.close();
}
