import { join } from "node:path";
import type { IdempotencyMode } from "@reckon/business-mock/settings";
import type { FaultCondition, RunModelKind } from "@reckon/experiment";
import type { Arm, PlannedFault } from "@reckon/kernel";
import type { BusinessFaults } from "./business-faults.ts";
import { loadScenarioSet, type ScenarioSet, scenarioSetDirectory } from "./dataset.ts";
import type { RunOptions } from "./run-scenario.ts";
import { expectsWantedReturnWritten, loadScenario, type Scenario } from "./scenario.ts";

export interface ExperimentBusinessMode {
  idempotency: IdempotencyMode;
  feeCheck: boolean;
}

export interface PlannedRun {
  scenario: Scenario;
  shouldComplete: boolean;
  condition: FaultCondition;
  arm: Arm;
  businessMode: ExperimentBusinessMode;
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
const defaultMode: ExperimentBusinessMode = { idempotency: "key", feeCheck: true };
const bothIdempotencyModes: ExperimentBusinessMode[] = [
  defaultMode,
  { idempotency: "none", feeCheck: true },
];
const bothFeeChecks: ExperimentBusinessMode[] = [
  defaultMode,
  { idempotency: "key", feeCheck: false },
];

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
  condition: FaultCondition;
  arms: readonly Arm[];
  modes: readonly ExperimentBusinessMode[];
  reachesHandoffArm: boolean;
  runs(scenarios: ExperimentScenarios): { scenario: Scenario; injection: Injection }[];
}

function onMain(applies: (scenario: Scenario) => boolean, injection: Injection) {
  return (scenarios: ExperimentScenarios) =>
    scenarios.main.filter(applies).map((scenario) => ({ scenario, injection }));
}

const everyScenario = () => true;

const conditionSpecs: readonly ConditionSpec[] = [
  {
    condition: "no_fault",
    arms: mainArms,
    modes: [defaultMode],
    reachesHandoffArm: false,
    runs: onMain(everyScenario, {}),
  },
  {
    condition: "brief_unavailability",
    arms: mainArms,
    modes: [defaultMode],
    reachesHandoffArm: false,
    runs: onMain(everyScenario, {
      businessFaults: { unavailability: { scope: "all", durationMs: 2000 } },
    }),
  },
  {
    condition: "crash_after_reads",
    arms: mainArms,
    modes: [defaultMode],
    reachesHandoffArm: true,
    runs: onMain((scenario) => readsOnItsPath(scenario, "query_aftersales_rules"), {
      faultPlan: [{ point: "after_read_before_checkpoint", target: "query_aftersales_rules" }],
    }),
  },
  {
    condition: "lost_response",
    arms: [...mainArms, "no_verify"],
    modes: bothIdempotencyModes,
    reachesHandoffArm: true,
    runs: onMain(shouldComplete, { businessFaults: lostCreation }),
  },
  {
    condition: "late_commit",
    arms: mainArms,
    modes: bothIdempotencyModes,
    reachesHandoffArm: true,
    runs: onMain(shouldComplete, { businessFaults: { lateCommit: ["create_aftersales"] } }),
  },
  {
    condition: "crash_between_writes",
    arms: mainArms,
    modes: [defaultMode],
    reachesHandoffArm: true,
    runs: onMain(shouldComplete, { faultPlan: betweenWrites }),
  },
  {
    condition: "prolonged_unavailability",
    arms: mainArms,
    modes: [defaultMode],
    reachesHandoffArm: true,
    runs: onMain(shouldComplete, {
      clockRate: 360,
      businessFaults: { unavailability: { scope: "writes", durationMs: 3 * 60 * 60_000 } },
    }),
  },
  {
    condition: "business_change",
    arms: ["turn_rerun", "call_checkpoint", "no_recheck"],
    modes: bothFeeChecks,
    reachesHandoffArm: true,
    runs: (scenarios) =>
      scenarios.businessChange.map(({ scenario, faultPlan }) => ({
        scenario,
        injection: { faultPlan },
      })),
  },
  {
    condition: "stall",
    arms: ["call_checkpoint"],
    modes: [defaultMode],
    reachesHandoffArm: true,
    runs: onMain(shouldComplete, {
      faultPlan: [{ point: "after_sent", target: "create_aftersales", effect: "stall" }],
    }),
  },
  {
    condition: "lost_response_own_application",
    arms: ["call_checkpoint", "no_verify"],
    modes: [defaultMode],
    reachesHandoffArm: true,
    runs: ({ ownApplication: { scenario, faultPlan } }) => [
      { scenario, injection: { faultPlan, businessFaults: lostCreation } },
    ],
  },
];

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
  for (const spec of conditionSpecs) {
    if (!wanted(options.conditions, spec.condition)) {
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
              condition: spec.condition,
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
