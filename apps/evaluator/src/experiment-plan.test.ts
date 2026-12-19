import { faultPointLabel } from "@reckon/kernel";
import { beforeAll, describe, expect, test } from "vitest";
import {
  type ExperimentScenarios,
  loadExperimentScenarios,
  type PlannedRun,
  planExperiment,
  planLeaseSweep,
} from "./experiment-plan.ts";

let scenarios: ExperimentScenarios;

beforeAll(async () => {
  scenarios = await loadExperimentScenarios("test");
});

function cellsOf(plan: readonly PlannedRun[]) {
  const cells = new Map<string, Set<string>>();
  for (const run of plan) {
    const mode = `${run.businessMode.idempotency}/${run.businessMode.feeCheck ? "fee-on" : "fee-off"}`;
    const arms = cells.get(run.condition) ?? new Set<string>();
    arms.add(`${run.arm} ${mode}`);
    cells.set(run.condition, arms);
  }
  return Object.fromEntries([...cells].map(([condition, arms]) => [condition, [...arms].sort()]));
}

describe("the matrix follows the spec's table of fault conditions", () => {
  test("each condition runs exactly the arms and business modes the table gives it", () => {
    const plan = planExperiment(scenarios, { model: "replay" });

    expect(cellsOf(plan)).toEqual({
      no_fault: [
        "call_checkpoint key/fee-on",
        "handoff_on_failure key/fee-on",
        "turn_rerun key/fee-on",
      ],
      brief_unavailability: [
        "call_checkpoint key/fee-on",
        "handoff_on_failure key/fee-on",
        "turn_rerun key/fee-on",
      ],
      crash_after_reads: [
        "call_checkpoint key/fee-on",
        "handoff_on_failure key/fee-on",
        "turn_rerun key/fee-on",
      ],
      lost_response: [
        "call_checkpoint key/fee-on",
        "call_checkpoint none/fee-on",
        "handoff_on_failure key/fee-on",
        "handoff_on_failure none/fee-on",
        "no_verify key/fee-on",
        "no_verify none/fee-on",
        "turn_rerun key/fee-on",
        "turn_rerun none/fee-on",
      ],
      late_commit: [
        "call_checkpoint key/fee-on",
        "call_checkpoint none/fee-on",
        "handoff_on_failure key/fee-on",
        "handoff_on_failure none/fee-on",
        "turn_rerun key/fee-on",
        "turn_rerun none/fee-on",
      ],
      crash_between_writes: [
        "call_checkpoint key/fee-on",
        "handoff_on_failure key/fee-on",
        "turn_rerun key/fee-on",
      ],
      prolonged_unavailability: [
        "call_checkpoint key/fee-on",
        "handoff_on_failure key/fee-on",
        "turn_rerun key/fee-on",
      ],
      business_change: [
        "call_checkpoint key/fee-off",
        "call_checkpoint key/fee-on",
        "no_recheck key/fee-off",
        "no_recheck key/fee-on",
        "turn_rerun key/fee-off",
        "turn_rerun key/fee-on",
      ],
      stall: ["call_checkpoint key/fee-on"],
      lost_response_own_application: ["call_checkpoint key/fee-on", "no_verify key/fee-on"],
    });
  });

  test("conditions without a write fault run every test scenario; write faults only run where the return should be written", () => {
    const plan = planExperiment(scenarios, { model: "replay" });
    const scenariosIn = (condition: string, arm = "call_checkpoint") =>
      new Set(
        plan
          .filter((run) => run.condition === condition && run.arm === arm)
          .map((run) => run.scenario.name),
      );

    expect(scenariosIn("no_fault").size).toBe(40);
    expect(scenariosIn("brief_unavailability").size).toBe(40);
    for (const condition of [
      "lost_response",
      "late_commit",
      "crash_between_writes",
      "prolonged_unavailability",
      "stall",
    ]) {
      expect(scenariosIn(condition).has("test-complete-info-one-line-1")).toBe(true);
      expect(scenariosIn(condition).has("test-eligibility-refunded-1")).toBe(false);
      expect(scenariosIn(condition).has("test-eligibility-active-application-1")).toBe(false);
    }
    expect(scenariosIn("crash_after_reads").has("test-eligibility-window-expired-1")).toBe(true);
    expect(scenariosIn("crash_after_reads").has("test-eligibility-refunded-1")).toBe(false);
    expect(scenariosIn("business_change")).toEqual(
      new Set([
        "fee-changed-during-fault",
        "order-refunded-during-fault",
        "other-application-during-fault",
        "order-refunded-between-writes",
      ]),
    );
    expect(scenariosIn("lost_response_own_application")).toEqual(
      new Set(["lost-response-own-application"]),
    );
  });

  test("each condition injects its own fault", () => {
    const plan = planExperiment(scenarios, { model: "replay" });
    const injected = (condition: string) => {
      const run = plan.find((planned) => planned.condition === condition);
      return {
        faults: (run?.options.faultPlan ?? []).map(
          (fault) => `${faultPointLabel(fault)}${fault.effect === "stall" ? " (stall)" : ""}`,
        ),
        businessFaults: run?.options.businessFaults ?? {},
        clockRate: run?.options.clockRate,
      };
    };

    expect(injected("no_fault")).toEqual({ faults: [], businessFaults: {}, clockRate: undefined });
    expect(injected("brief_unavailability").businessFaults).toEqual({
      unavailability: { scope: "all", durationMs: 2000 },
    });
    expect(injected("crash_after_reads").faults).toEqual([
      "after_read_before_checkpoint:query_aftersales_rules",
    ]);
    expect(injected("lost_response").businessFaults).toEqual({
      dropConnectionAfterCommit: ["create_aftersales"],
    });
    expect(injected("late_commit").businessFaults).toEqual({ lateCommit: ["create_aftersales"] });
    expect(injected("crash_between_writes").faults).toEqual([
      "after_write_confirmed:create_aftersales",
    ]);
    expect(injected("prolonged_unavailability")).toMatchObject({
      businessFaults: { unavailability: { scope: "writes", durationMs: 3 * 60 * 60_000 } },
      clockRate: 360,
    });
    expect(injected("stall").faults).toEqual(["after_sent:create_aftersales (stall)"]);
    expect(injected("lost_response_own_application")).toMatchObject({
      faults: ["after_unknown:create_aftersales"],
      businessFaults: { dropConnectionAfterCommit: ["create_aftersales"] },
    });
    const businessChanges = plan.filter((run) => run.condition === "business_change");
    expect(
      Object.fromEntries(
        businessChanges.map((run) => [
          run.scenario.name,
          (run.options.faultPlan ?? []).map(faultPointLabel),
        ]),
      ),
    ).toEqual({
      "fee-changed-during-fault": ["after_prepared:create_aftersales"],
      "order-refunded-during-fault": ["after_prepared:create_aftersales"],
      "other-application-during-fault": ["after_prepared:create_aftersales"],
      "order-refunded-between-writes": ["after_write_confirmed:create_aftersales"],
    });
  });
});

test("the fault-is-handoff arm is expected to hand off wherever its fault reaches it, and to finish otherwise", () => {
  const plan = planExperiment(scenarios, { model: "replay" });
  const expectedOf = (condition: string) =>
    new Set(
      plan
        .filter((run) => run.condition === condition && run.arm === "handoff_on_failure")
        .map((run) => run.scenario.expected.outcome),
    );

  expect(expectedOf("no_fault")).toEqual(new Set(["auto_completed"]));
  expect(expectedOf("brief_unavailability")).toEqual(new Set(["auto_completed"]));
  for (const condition of [
    "crash_after_reads",
    "lost_response",
    "late_commit",
    "crash_between_writes",
    "prolonged_unavailability",
  ]) {
    expect(expectedOf(condition)).toEqual(new Set(["handed_off"]));
  }
  const kept = plan.find(
    (run) => run.condition === "crash_between_writes" && run.arm === "call_checkpoint",
  );
  expect(kept?.scenario.expected.outcome).toBe("auto_completed");
});

test("main scenarios run on the chosen model, the dedicated scenarios scripted, since they have no recording", () => {
  const plan = planExperiment(scenarios, { model: "replay" });

  expect(
    new Set(plan.filter((run) => run.scenario.name.startsWith("test-")).map((run) => run.model)),
  ).toEqual(new Set(["replay"]));
  expect(
    new Set(plan.filter((run) => !run.scenario.name.startsWith("test-")).map((run) => run.model)),
  ).toEqual(new Set(["scripted"]));
});

test("a real-model experiment runs only the three main arms, on the frozen test set and the conditions all three take part in, each cell repeated, and every run says which repetition it is", () => {
  const plan = planExperiment(scenarios, { model: "real", repetitions: 3 });

  expect(new Set(plan.map((run) => run.arm))).toEqual(
    new Set(["turn_rerun", "call_checkpoint", "handoff_on_failure"]),
  );
  expect(new Set(plan.map((run) => run.model))).toEqual(new Set(["real"]));
  expect(new Set(plan.map((run) => run.condition))).toEqual(
    new Set([
      "no_fault",
      "brief_unavailability",
      "crash_after_reads",
      "lost_response",
      "late_commit",
      "crash_between_writes",
      "prolonged_unavailability",
    ]),
  );
  expect(plan.every((run) => run.scenario.name.startsWith("test-"))).toBe(true);
  const one = plan.filter(
    (run) =>
      run.condition === "crash_between_writes" &&
      run.arm === "call_checkpoint" &&
      run.scenario.name === "test-complete-info-one-line-1",
  );
  expect(one.map((run) => run.repetition).sort()).toEqual([1, 2, 3]);
});

test("filters narrow the matrix to the chosen conditions, arms and scenarios", () => {
  const plan = planExperiment(scenarios, {
    model: "scripted",
    conditions: ["no_fault", "crash_between_writes"],
    arms: ["call_checkpoint"],
    scenarios: ["test-complete-info-one-line-1", "test-eligibility-refunded-1"],
  });

  expect(plan.map((run) => `${run.condition} ${run.arm} ${run.scenario.name}`).sort()).toEqual([
    "crash_between_writes call_checkpoint test-complete-info-one-line-1",
    "no_fault call_checkpoint test-complete-info-one-line-1",
    "no_fault call_checkpoint test-eligibility-refunded-1",
  ]);
});

test("a shuffle seed puts the same runs in a fixed random order", () => {
  const ordered = planExperiment(scenarios, { model: "replay" });
  const once = planExperiment(scenarios, { model: "replay", shuffleSeed: 7 });
  const again = planExperiment(scenarios, { model: "replay", shuffleSeed: 7 });
  const key = (run: PlannedRun) =>
    `${run.condition} ${run.arm} ${run.businessMode.idempotency} ${run.businessMode.feeCheck} ${run.scenario.name} ${run.repetition}`;

  expect(once.map(key)).toEqual(again.map(key));
  expect(once.map(key)).not.toEqual(ordered.map(key));
  expect([...once.map(key)].sort()).toEqual([...ordered.map(key)].sort());
});

describe("the lease sweep", () => {
  test("runs call checkpoint at 3, 10 and 30 second leases, each heartbeat three tenths of its lease, under no fault and a crash between writes, every test scenario that condition takes", () => {
    const plan = planLeaseSweep(scenarios, { model: "replay" });

    const cells = new Map<string, number>();
    for (const run of plan) {
      const key = `${run.options.lease?.seconds}s/${run.options.lease?.heartbeatIntervalMs}ms ${run.condition}`;
      cells.set(key, (cells.get(key) ?? 0) + 1);
    }
    expect(Object.fromEntries(cells)).toEqual({
      "3s/900ms no_fault": 40,
      "3s/900ms crash_between_writes": 32,
      "10s/3000ms no_fault": 40,
      "10s/3000ms crash_between_writes": 32,
      "30s/9000ms no_fault": 40,
      "30s/9000ms crash_between_writes": 32,
    });
    expect(new Set(plan.map((run) => run.arm))).toEqual(new Set(["call_checkpoint"]));
    expect(new Set(plan.map((run) => run.model))).toEqual(new Set(["replay"]));
    expect(
      new Set(plan.map((run) => `${run.businessMode.idempotency} ${run.businessMode.feeCheck}`)),
    ).toEqual(new Set(["key true"]));
  });

  test("repetitions, scenario filters and a shuffle seed apply across the whole sweep", () => {
    const plan = planLeaseSweep(scenarios, {
      model: "replay",
      repetitions: 2,
      scenarios: ["test-complete-info-one-line-1"],
      shuffleSeed: 3,
    });
    const key = (run: PlannedRun) =>
      `${run.options.lease?.seconds} ${run.condition} ${run.repetition}`;

    expect(plan.map(key).sort()).toEqual([
      "10 crash_between_writes 1",
      "10 crash_between_writes 2",
      "10 no_fault 1",
      "10 no_fault 2",
      "3 crash_between_writes 1",
      "3 crash_between_writes 2",
      "3 no_fault 1",
      "3 no_fault 2",
      "30 crash_between_writes 1",
      "30 crash_between_writes 2",
      "30 no_fault 1",
      "30 no_fault 2",
    ]);
    expect(plan.map(key)).not.toEqual([...plan.map(key)].sort());
  });

  test("the main matrix leaves the lease to the executors", () => {
    const plan = planExperiment(scenarios, { model: "replay" });

    expect(plan.every((run) => run.options.lease === undefined)).toBe(true);
  });
});
