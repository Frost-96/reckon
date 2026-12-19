import { join } from "node:path";
import {
  type BusinessMode,
  type FaultCondition,
  faultConditions,
  type RunModelKind,
} from "@reckon/experiment";
import type { Arm, LeaseTiming, PlannedFault } from "@reckon/kernel";
import type { BusinessFaults } from "./business-faults.ts";
import { loadScenarioSet, type ScenarioSet, scenarioSetDirectory } from "./dataset.ts";
import type { RunOptions } from "./run-scenario.ts";
import { expectsWantedReturnWritten, loadScenario, type Scenario } from "./scenario.ts";

export interface PlannedRun {
  scenario: Scenario;
  shouldComplete: boolean;
  condition: FaultCondition;
  arm: Arm;
  businessMode: BusinessMode;
  model: RunModelKind;
  repetition: number;
  options: Omit<RunOptions, "model" | "watchStream">;
}

export interface DedicatedScenario {
  scenario: Scenario;
  faultPlan: PlannedFault[];
}

export interface ExperimentScenarios {
  set: ScenarioSet;
  main: Scenario[];
  businessChange: DedicatedScenario[];
  ownApplication: DedicatedScenario;
}

export interface PlanOptions {
  model: RunModelKind;
  repetitions?: number;
  conditions?: readonly FaultCondition[];
  arms?: readonly Arm[];
  scenarios?: readonly string[];
  shuffleSeed?: number;
}

const mainArms = ["turn_rerun", "call_checkpoint", "handoff_on_failure"] as const satisfies Arm[];
const ablations: ReadonlySet<Arm> = new Set<Arm>(["no_verify", "no_recheck"]);
const defaultMode: BusinessMode = { idempotency: "key", feeCheck: true };
const bothIdempotencyModes: BusinessMode[] = [defaultMode, { idempotency: "none", feeCheck: true }];
const bothFeeChecks: BusinessMode[] = [defaultMode, { idempotency: "key", feeCheck: false }];

const beforeCreating: PlannedFault[] = [{ point: "after_prepared", target: "create_aftersales" }];
const betweenWrites: PlannedFault[] = [
  { point: "after_write_confirmed", target: "create_aftersales" },
];
const lostCreation: BusinessFaults = { dropConnectionAfterCommit: ["create_aftersales"] };

const businessChangeFaults: Record<string, PlannedFault[]> = {
  "fee-changed-during-fault": beforeCreating,
  "order-refunded-during-fault": beforeCreating,
  "other-application-during-fault": beforeCreating,
  "order-refunded-between-writes": betweenWrites,
};
const ownApplicationScenario = "lost-response-own-application";

const dedicatedDirectory = join(import.meta.dirname, "../scenarios");

export async function loadExperimentScenarios(set: ScenarioSet): Promise<ExperimentScenarios> {
  const dedicated = async (name: string, faultPlan: PlannedFault[]) => ({
    scenario: await loadScenario(join(dedicatedDirectory, `${name}.json`)),
    faultPlan,
  });
  return {
    set,
    main: await loadScenarioSet(scenarioSetDirectory(set)),
    businessChange: await Promise.all(
      Object.entries(businessChangeFaults).map(([name, faultPlan]) => dedicated(name, faultPlan)),
    ),
    ownApplication: await dedicated(ownApplicationScenario, [
      { point: "after_unknown", target: "create_aftersales" },
    ]),
  };
}

export function shouldComplete(scenario: Scenario): boolean {
  return scenario.simulatedUser.confirmations.length > 0 && expectsWantedReturnWritten(scenario);
}

function readsOnItsPath(scenario: Scenario, tool: string): boolean {
  return scenario.model.turns.some((turn) =>
    turn.some((response) => response.toolCalls?.some((call) => call.name === tool) ?? false),
  );
}

interface Injection {
  faultPlan?: PlannedFault[];
  businessFaults?: BusinessFaults;
  clockRate?: number;
}

interface ConditionSpec {
  arms: readonly Arm[];
  modes: readonly BusinessMode[];
  reachesHandoffArm: boolean;
  runs(scenarios: ExperimentScenarios): { scenario: Scenario; injection: Injection }[];
}

function onMain(applies: (scenario: Scenario) => boolean, injection: Injection) {
  return (scenarios: ExperimentScenarios) =>
    scenarios.main.filter(applies).map((scenario) => ({ scenario, injection }));
}

const everyScenario = () => true;

const conditionSpecs: Record<FaultCondition, ConditionSpec> = {
  no_fault: {
    arms: mainArms,
    modes: [defaultMode],
    reachesHandoffArm: false,
    runs: onMain(everyScenario, {}),
  },
  brief_unavailability: {
    arms: mainArms,
    modes: [defaultMode],
    reachesHandoffArm: false,
    runs: onMain(everyScenario, {
      businessFaults: { unavailability: { scope: "all", durationMs: 2000 } },
    }),
  },
  crash_after_reads: {
    arms: mainArms,
    modes: [defaultMode],
    reachesHandoffArm: true,
    runs: onMain((scenario) => readsOnItsPath(scenario, "query_aftersales_rules"), {
      faultPlan: [{ point: "after_read_before_checkpoint", target: "query_aftersales_rules" }],
    }),
  },
  lost_response: {
    arms: [...mainArms, "no_verify"],
    modes: bothIdempotencyModes,
    reachesHandoffArm: true,
    runs: onMain(shouldComplete, { businessFaults: lostCreation }),
  },
  late_commit: {
    arms: mainArms,
    modes: bothIdempotencyModes,
    reachesHandoffArm: true,
    runs: onMain(shouldComplete, { businessFaults: { lateCommit: ["create_aftersales"] } }),
  },
  crash_between_writes: {
    arms: mainArms,
    modes: [defaultMode],
    reachesHandoffArm: true,
    runs: onMain(shouldComplete, { faultPlan: betweenWrites }),
  },
  prolonged_unavailability: {
    arms: mainArms,
    modes: [defaultMode],
    reachesHandoffArm: true,
    runs: onMain(shouldComplete, {
      clockRate: 360,
      businessFaults: { unavailability: { scope: "writes", durationMs: 3 * 60 * 60_000 } },
    }),
  },
  business_change: {
    arms: ["turn_rerun", "call_checkpoint", "no_recheck"],
    modes: bothFeeChecks,
    reachesHandoffArm: true,
    runs: (scenarios) =>
      scenarios.businessChange.map(({ scenario, faultPlan }) => ({
        scenario,
        injection: { faultPlan },
      })),
  },
  stall: {
    arms: ["call_checkpoint"],
    modes: [defaultMode],
    reachesHandoffArm: true,
    runs: onMain(shouldComplete, {
      faultPlan: [{ point: "after_sent", target: "create_aftersales", effect: "stall" }],
    }),
  },
  lost_response_own_application: {
    arms: ["call_checkpoint", "no_verify"],
    modes: [defaultMode],
    reachesHandoffArm: true,
    runs: ({ ownApplication: { scenario, faultPlan } }) => [
      { scenario, injection: { faultPlan, businessFaults: lostCreation } },
    ],
  },
};

function expectedUnder(spec: ConditionSpec, arm: Arm, scenario: Scenario): Scenario {
  if (arm !== "handoff_on_failure" || !spec.reachesHandoffArm) {
    return scenario;
  }
  return { ...scenario, expected: { ...scenario.expected, outcome: "handed_off" } };
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: readonly T[], seed: number): T[] {
  const random = seededRandom(seed);
  const result = [...items];
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j] as T, result[i] as T];
  }
  return result;
}

export function planExperiment(scenarios: ExperimentScenarios, options: PlanOptions): PlannedRun[] {
  const repetitions = options.repetitions ?? 1;
  const mainNames = new Set(scenarios.main.map((scenario) => scenario.name));
  const wanted = <T>(chosen: readonly T[] | undefined, value: T) =>
    chosen === undefined || chosen.includes(value);
  const plan: PlannedRun[] = [];
  for (const condition of faultConditions) {
    const spec = conditionSpecs[condition];
    if (!wanted(options.conditions, condition)) {
      continue;
    }
    if (options.model === "real" && !mainArms.every((arm) => spec.arms.includes(arm))) {
      continue;
    }
    const arms = spec.arms.filter(
      (arm) => wanted(options.arms, arm) && !(options.model === "real" && ablations.has(arm)),
    );
    for (const { scenario, injection } of spec.runs(scenarios)) {
      if (!wanted(options.scenarios, scenario.name)) {
        continue;
      }
      const model =
        options.model === "real" || mainNames.has(scenario.name) ? options.model : "scripted";
      for (const businessMode of spec.modes) {
        for (const arm of arms) {
          for (let repetition = 1; repetition <= repetitions; repetition += 1) {
            plan.push({
              scenario: expectedUnder(spec, arm, scenario),
              shouldComplete: shouldComplete(scenario),
              condition,
              arm,
              businessMode,
              model,
              repetition,
              options: {
                arm,
                idempotencyMode: businessMode.idempotency,
                checkFee: businessMode.feeCheck,
                faultPlan: injection.faultPlan ?? [],
                businessFaults: injection.businessFaults ?? {},
                ...(injection.clockRate === undefined ? {} : { clockRate: injection.clockRate }),
              },
            });
          }
        }
      }
    }
  }
  return options.shuffleSeed === undefined ? plan : shuffled(plan, options.shuffleSeed);
}

export type LeaseSweepOptions = Pick<
  PlanOptions,
  "model" | "repetitions" | "scenarios" | "shuffleSeed"
>;

export const leaseSweepSeconds = [3, 10, 30] as const;
export const leaseSweepArm: Arm = "call_checkpoint";
const heartbeatShareOfLease = 0.3;

export const leaseSweepConditions = [
  "no_fault",
  "crash_between_writes",
] as const satisfies FaultCondition[];

export function leaseOfSweep(seconds: number): LeaseTiming {
  return { seconds, heartbeatIntervalMs: Math.round(seconds * 1000 * heartbeatShareOfLease) };
}

export function planLeaseSweep(
  scenarios: ExperimentScenarios,
  options: LeaseSweepOptions,
): PlannedRun[] {
  const { shuffleSeed, ...unshuffled } = options;
  const plan = leaseSweepSeconds.flatMap((seconds) => {
    const lease = leaseOfSweep(seconds);
    return planExperiment(scenarios, {
      ...unshuffled,
      conditions: leaseSweepConditions,
      arms: [leaseSweepArm],
    }).map((run) => ({ ...run, options: { ...run.options, lease } }));
  });
  return shuffleSeed === undefined ? plan : shuffled(plan, shuffleSeed);
}
