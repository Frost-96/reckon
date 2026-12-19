import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { idempotencyModes, writeEndpoints } from "@reckon/business-mock/schema";
import type { IdempotencyMode } from "@reckon/business-mock/settings";
import type { Arm } from "@reckon/kernel";
import type { BusinessFaults } from "./business-faults.ts";
import { freePort, runCommand as run } from "./compose-project.ts";
import type { DraftFate } from "./customer-view.ts";
import { type RunOptions, runScenario, type ScenarioResult } from "./run-scenario.ts";
import { loadScenario, type Scenario } from "./scenario.ts";
import { connectToStack } from "./stack-environment.ts";
import { describeArrivals, idempotencyRaceFailures } from "./stall-report.ts";

interface SuiteRun {
  name: string;
  scenario:
    | "return-one-kettle"
    | "order-status-streamed"
    | "fee-changed-during-fault"
    | "order-refunded-during-fault"
    | "lost-response-own-application";
  description?: string;
  expected?: Scenario["expected"];
  options: RunOptions;
  check?: (result: ScenarioResult) => string[];
  observeOnly?: true;
}

function intentStates(...expected: string[]) {
  return (result: ScenarioResult): string[] => {
    const states = result.writeIntents.map((intent) => intent.state);
    return states.join() === expected.join()
      ? []
      : [`write intents ended ${states.join(", ")}, expected ${expected.join(", ")}`];
  };
}

function draftFates(...fates: DraftFate[]) {
  return (result: ScenarioResult): string[] => {
    const seen = new Set(result.stream?.drafts.map((draft) => draft.fate));
    return fates.filter((fate) => !seen.has(fate)).map((fate) => `no draft was ${fate}`);
  };
}

type Operation = (typeof writeEndpoints)[number];

const refusedResends = {
  create_aftersales: "ACTIVE_AFTERSALES_EXISTS",
  create_return_shipment: "RETURN_SHIPMENT_EXISTS",
} as const satisfies Record<Operation, string>;

const lostResponse = (
  operation: Operation,
  arm: Arm,
  idempotencyMode: IdempotencyMode,
): SuiteRun => {
  const first = operation === "create_aftersales";
  const run = {
    name: `response of ${operation} lost, then crash, idempotency ${idempotencyMode}`,
    scenario: "return-one-kettle",
    options: {
      arm,
      idempotencyMode,
      faultPlan: [{ point: "after_unknown", target: operation }],
      businessFaults: { dropConnectionAfterCommit: [operation] },
    },
  } satisfies SuiteRun;
  if (arm !== "no_verify") {
    return {
      ...run,
      check: intentStates(
        ...(first ? ["VERIFIED_DONE", "CONFIRMED"] : ["CONFIRMED", "VERIFIED_DONE"]),
      ),
    };
  }
  if (idempotencyMode === "key") {
    return { ...run, check: intentStates("CONFIRMED", "CONFIRMED") };
  }
  return {
    ...run,
    expected: {
      outcome: "auto_completed",
      business: [
        {
          kind: "aftersales",
          orderId: "O1",
          lineId: "L1",
          includeSeeded: true,
          count: 1,
          returnShipment: !first,
        },
        { kind: "aftersales", orderId: "O1", lineId: "L2", includeSeeded: true, count: 0 },
      ],
    },
    check: (result) => [
      ...intentStates(...(first ? ["REJECTED"] : ["CONFIRMED", "REJECTED"]))(result),
      ...(result.rejections[0]?.code === refusedResends[operation]
        ? []
        : [`the resend was refused with ${result.rejections[0]?.code}`]),
    ],
  };
};

const lateCommit = (operation: Operation, arm: Arm, idempotencyMode: IdempotencyMode): SuiteRun => {
  const name = `${operation} committed late, idempotency ${idempotencyMode}`;
  const businessFaults = { lateCommit: [operation] };
  if (arm === "handoff_on_failure") {
    const earlier = operation === "create_aftersales" ? [] : ["CONFIRMED"];
    return handedOff(
      name,
      { idempotencyMode, businessFaults },
      "WRITE_OUTCOME_UNKNOWN",
      ...earlier,
      "VERIFIED_ABSENT",
    );
  }
  return {
    name,
    scenario: "return-one-kettle",
    options: { arm, idempotencyMode, businessFaults },
    check: intentStates("CONFIRMED", "CONFIRMED"),
  };
};

const stalledBeforeSending = (
  operation: Operation,
  idempotencyMode: IdempotencyMode,
): SuiteRun => ({
  name: `executor stalled before sending ${operation}, idempotency ${idempotencyMode}`,
  scenario: "return-one-kettle",
  options: {
    idempotencyMode,
    faultPlan: [{ point: "after_sent", target: operation, effect: "stall" }],
  },
  check: (result) => {
    const stall = result.faults[0]?.stall;
    return [
      ...intentStates("CONFIRMED", "CONFIRMED")(result),
      ...(stall?.fenced === true ? [] : ["the woken executor's checkpoint was not fenced"]),
      ...(stall?.staleRequest === "DEADLINE_EXCEEDED"
        ? []
        : [`the request built before the stall ended ${stall?.staleRequest ?? "unsent"}`]),
      ...(result.faults[0]?.containerRestartMs == null ? [] : ["the stalled container restarted"]),
    ];
  },
});

const leaseShorterThanDeadline =
  "租约 2 s、心跳 0.5 s、截止时刻 Δ 5 s。假死前最后一次续约至多早 0.5 s，租约在假死后 1.5–2 s 到期；" +
  "看门狗每 1 s 扫描，至迟 3 s 记过期；对端执行进程每 0.5 s 认领，至迟 3.5 s 接管；" +
  "唤醒进程每 0.1 s 检查，至迟 ≈3.6 s 发出旧请求，比 5 s 截止时刻早约 1.4 s。" +
  "接管实例不核验，复查后以同一幂等 key 重发，旧请求与重发谁先到达不可控。";

const stalledAgainstResend = (operation: Operation, idempotencyMode: IdempotencyMode): SuiteRun => {
  const run = {
    name: `executor stalled after sending ${operation}, lease shorter than the deadline, idempotency ${idempotencyMode}`,
    description: leaseShorterThanDeadline,
    scenario: "return-one-kettle",
    options: {
      arm: "no_verify",
      idempotencyMode,
      lease: { seconds: 2, heartbeatIntervalMs: 500 },
      faultPlan: [{ point: "after_sent", target: operation, effect: "stall" }],
    },
  } satisfies SuiteRun;
  if (idempotencyMode === "none") {
    return { ...run, observeOnly: true };
  }
  return {
    ...run,
    check: (result) => [
      ...intentStates("CONFIRMED", "CONFIRMED")(result),
      ...idempotencyRaceFailures(result.faults[0]?.stall),
      ...(result.writes.duplicateWrites === 0
        ? []
        : [`${result.writes.duplicateWrites} duplicate writes in the business database`]),
      ...(result.faults[0]?.containerRestartMs == null ? [] : ["the stalled container restarted"]),
    ],
  };
};

const brief = (name: string, businessFaults: BusinessFaults, arm: Arm): SuiteRun => ({
  name,
  scenario: "return-one-kettle",
  options: { arm, businessFaults },
});

const handedOff = (
  name: string,
  options: Omit<RunOptions, "arm">,
  trigger: string,
  ...states: string[]
): SuiteRun => {
  const written = states.filter(
    (state) => state === "CONFIRMED" || state === "VERIFIED_DONE",
  ).length;
  const kettle = written === 0 ? { count: 0 } : { count: 1, returnShipment: written === 2 };
  return {
    name,
    scenario: "return-one-kettle",
    expected: {
      outcome: "handed_off",
      business: [
        { kind: "aftersales", orderId: "O1", lineId: "L1", includeSeeded: true, ...kettle },
        { kind: "aftersales", orderId: "O1", lineId: "L2", includeSeeded: true, count: 0 },
      ],
    },
    options: { ...options, arm: "handoff_on_failure" },
    check: (result) => {
      const handoff = result.handoff?.info;
      const told = handoff?.writeIntents.map((intent) => intent.state) ?? [];
      return [
        ...intentStates(...states)(result),
        ...(handoff?.trigger === trigger && handoff.reason === trigger
          ? []
          : [`handed off for ${handoff?.reason} after ${handoff?.trigger}, not ${trigger}`]),
        ...(told.join() === states.join() ? [] : [`the handoff told ${told.join(", ")}`]),
      ];
    },
  };
};

const outage = { unavailability: { scope: "writes", durationMs: 60_000 } } as const;

const longOutage = (outageHours: number, arm: "call_checkpoint" | "turn_rerun"): SuiteRun => {
  const waitedOut = outageHours < 6;
  return {
    name: `writes turned away for ${outageHours} h of business time`,
    scenario: "return-one-kettle",
    ...(waitedOut
      ? {}
      : {
          expected: {
            outcome: "handed_off",
            business: [
              { kind: "aftersales", orderId: "O1", lineId: "L1", includeSeeded: true, count: 0 },
            ],
          },
        }),
    options: {
      arm,
      clockRate: 360,
      businessFaults: {
        unavailability: { scope: "writes", durationMs: outageHours * 60 * 60_000 },
      },
    },
    check: (result) => {
      const notices = result.conversation.messages.filter(
        (message) => message.payload?.kind === "waiting_external",
      ).length;
      const reason = result.handoff?.info.reason ?? null;
      return [
        ...(waitedOut
          ? intentStates("CONFIRMED", "CONFIRMED")(result)
          : intentStates("PREPARED")(result)),
        ...(notices === 1 ? [] : [`the customer was told of the wait ${notices} times`]),
        ...(reason === (waitedOut ? null : "EXTERNAL_WAIT_EXCEEDED")
          ? []
          : [`handed off for ${reason}`]),
      ];
    },
  };
};

const suite: SuiteRun[] = [
  {
    name: "no fault",
    scenario: "return-one-kettle",
    options: {},
    check: intentStates("CONFIRMED", "CONFIRMED"),
  },
  {
    name: "crash between the two writes",
    scenario: "return-one-kettle",
    options: { faultPlan: [{ point: "after_write_confirmed", target: "create_aftersales" }] },
    check: (result) => [
      ...intentStates("CONFIRMED", "CONFIRMED")(result),
      ...(result.faults[0]?.containerRestartMs == null ? ["the container did not restart"] : []),
    ],
  },
  {
    name: "crash mid-stream, stream watched",
    scenario: "order-status-streamed",
    options: { faultPlan: [{ point: "mid_model_stream" }], watchStream: true },
    check: draftFates("discarded", "replaced"),
  },
  ...idempotencyModes.flatMap((mode) =>
    (["call_checkpoint", "turn_rerun", "no_verify"] as const).flatMap((arm) =>
      writeEndpoints.map((operation) => lostResponse(operation, arm, mode)),
    ),
  ),
  ...idempotencyModes.flatMap((mode) =>
    (["call_checkpoint", "turn_rerun", "handoff_on_failure"] as const).flatMap((arm) =>
      writeEndpoints.map((operation) => lateCommit(operation, arm, mode)),
    ),
  ),
  ...idempotencyModes.flatMap((mode) =>
    writeEndpoints.map((operation) => stalledBeforeSending(operation, mode)),
  ),
  ...idempotencyModes.flatMap((mode) =>
    writeEndpoints.map((operation) => stalledAgainstResend(operation, mode)),
  ),
  {
    name: "crash after a read",
    scenario: "return-one-kettle",
    options: {
      arm: "turn_rerun",
      faultPlan: [{ point: "after_read_before_checkpoint", target: "query_order" }],
    },
    check: ({ turnReruns }) =>
      turnReruns[0]?.turn === 1 && turnReruns[0].discarded.modelCalls === 1
        ? []
        : [`expected turn 1 rerun with 1 model call discarded, got ${JSON.stringify(turnReruns)}`],
  },
  {
    name: "crash between the two writes",
    scenario: "return-one-kettle",
    options: {
      arm: "turn_rerun",
      faultPlan: [{ point: "after_write_confirmed", target: "create_aftersales" }],
    },
    check: (result) => [
      ...intentStates("CONFIRMED", "CONFIRMED")(result),
      ...(result.turnReruns[0]?.replanning === "kept"
        ? []
        : [`the rerun's replanning was ${result.turnReruns[0]?.replanning}, expected kept`]),
    ],
  },
  {
    name: "fee changed during the fault, fee check off",
    scenario: "fee-changed-during-fault",
    options: {
      faultPlan: [{ point: "after_prepared", target: "create_aftersales" }],
      checkFee: false,
    },
  },
  {
    name: "order refunded during the fault",
    scenario: "order-refunded-during-fault",
    options: { faultPlan: [{ point: "after_prepared", target: "create_aftersales" }] },
  },
  {
    name: "lost response not taken for a conflicting application",
    scenario: "lost-response-own-application",
    options: {
      faultPlan: [{ point: "after_unknown", target: "create_aftersales" }],
      businessFaults: { dropConnectionAfterCommit: ["create_aftersales"] },
    },
    check: intentStates("VERIFIED_DONE", "CONFIRMED"),
  },
  {
    name: "no fault",
    scenario: "return-one-kettle",
    options: { arm: "handoff_on_failure" },
    check: intentStates("CONFIRMED", "CONFIRMED"),
  },
  handedOff(
    "crash after a read",
    { faultPlan: [{ point: "after_read_before_checkpoint", target: "query_order" }] },
    "LEASE_EXPIRED",
  ),
  handedOff(
    "crash between the two writes",
    { faultPlan: [{ point: "after_write_confirmed", target: "create_aftersales" }] },
    "LEASE_EXPIRED",
    "CONFIRMED",
  ),
  ...idempotencyModes.flatMap((idempotencyMode) => [
    handedOff(
      `response of create_aftersales lost, idempotency ${idempotencyMode}`,
      { idempotencyMode, businessFaults: { dropConnectionAfterCommit: ["create_aftersales"] } },
      "WRITE_OUTCOME_UNKNOWN",
      "VERIFIED_DONE",
    ),
    handedOff(
      `response of create_aftersales lost, then crash, idempotency ${idempotencyMode}`,
      {
        idempotencyMode,
        faultPlan: [{ point: "after_unknown", target: "create_aftersales" }],
        businessFaults: { dropConnectionAfterCommit: ["create_aftersales"] },
      },
      "LEASE_EXPIRED",
      "VERIFIED_DONE",
    ),
    handedOff(
      `response of create_return_shipment lost, then crash, idempotency ${idempotencyMode}`,
      {
        idempotencyMode,
        faultPlan: [{ point: "after_unknown", target: "create_return_shipment" }],
        businessFaults: { dropConnectionAfterCommit: ["create_return_shipment"] },
      },
      "LEASE_EXPIRED",
      "CONFIRMED",
      "VERIFIED_DONE",
    ),
  ]),
  handedOff(
    "writes turned away past the retries",
    { businessFaults: outage },
    "RETRIES_EXHAUSTED",
    "PREPARED",
  ),
  ...(["call_checkpoint", "turn_rerun", "handoff_on_failure"] as const).flatMap((arm) => [
    brief(
      "writes turned away for 2 s",
      { unavailability: { scope: "writes", durationMs: 2000 } },
      arm,
    ),
    brief(
      "reads answered 5 s late for 2 s",
      { responseDelay: { scope: "reads", delayMs: 5000, durationMs: 2000 } },
      arm,
    ),
  ]),
  ...(["call_checkpoint", "turn_rerun"] as const).flatMap((arm) => [
    longOutage(3, arm),
    longOutage(7, arm),
  ]),
];

function recoveryFailures(result: ScenarioResult): string[] {
  return result.faults.flatMap((fault) =>
    Object.entries(fault.recovery ?? {})
      .filter(([, ms]) => typeof ms !== "number")
      .map(([segment]) => `${fault.faultPoint}: no ${segment}`),
  );
}

function failuresOf(run: SuiteRun, result: ScenarioResult): string[] {
  const failures = [...recoveryFailures(result), ...(run.check?.(result) ?? [])];
  if (!result.passed) {
    failures.unshift(
      `did not pass: outcome ${result.outcome.actual} (expected ${result.outcome.expected}), ` +
        `assertions ${result.assertions.map((a) => (a.passed ? "ok" : a.failures.join("; "))).join(" | ")}, ` +
        `faults ${JSON.stringify(result.faults.map((f) => [f.faultPoint, f.fired]))}, ` +
        `business faults ${JSON.stringify(result.businessFaults.map((f) => [f.mode, f.hit]))}` +
        (result.stream === undefined
          ? ""
          : `, stream consistent ${result.stream.consistent}` +
            `, timeline consistent ${result.stream.timeline.consistent}`),
    );
  }
  return failures;
}

function observationsOf(result: ScenarioResult): string[] {
  const stalls = result.faults.flatMap((fault) =>
    fault.stall === undefined ? [] : [`${fault.faultPoint}: ${describeArrivals(fault.stall)}`],
  );
  if (stalls.length === 0) {
    return [];
  }
  const rejected = new Map(result.rejections.map(({ operation, code }) => [operation, code]));
  const intents = result.writeIntents
    .map(({ operation, state }) =>
      rejected.has(operation) ? `${state} (${rejected.get(operation)})` : state,
    )
    .join(", ");
  const { duplicateWrites, wrongWrites, toldFailedButWritten } = result.writes;
  return [
    ...stalls,
    `write intents ${intents}; duplicate writes ${duplicateWrites}, wrong writes ${wrongWrites}, ` +
      `told failed but written ${toldFailedButWritten}`,
  ];
}

const usage = "Usage: pnpm test:scenarios [--only <text in the run's label>]... [--repeat <n>]";
const { values: args } = (() => {
  try {
    return parseArgs({
      options: {
        only: { type: "string", multiple: true, default: [] },
        repeat: { type: "string", default: "1" },
      },
    });
  } catch (error) {
    console.error(`${String(error)}\n${usage}`);
    process.exit(2);
  }
})();
const repeat = Number(args.repeat);
if (!Number.isInteger(repeat) || repeat < 1) {
  console.error(`--repeat takes a positive whole number, not ${args.repeat}\n${usage}`);
  process.exit(2);
}
const labelOf = (suiteRun: SuiteRun) =>
  `${suiteRun.name} [${suiteRun.options.arm ?? "call_checkpoint"}]`;
const selected = suite
  .filter(
    (suiteRun) =>
      args.only.length === 0 || args.only.some((text) => labelOf(suiteRun).includes(text)),
  )
  .flatMap((suiteRun) => Array.from({ length: repeat }, () => suiteRun));
if (selected.length === 0) {
  console.error(`No scenario run's label contains ${args.only.join(" or ")}\n${usage}`);
  process.exit(2);
}

const id = randomBytes(4).toString("hex");
const project = `reckon-scenarios-${id}`;
const imageTag = `scenarios-${id}`;
const stackEnv: NodeJS.ProcessEnv = {
  ...process.env,
  POSTGRES_PORT: String(await freePort()),
  API_PORT: String(await freePort()),
  BUSINESS_MOCK_PORT: String(await freePort()),
  APP_IMAGE_TAG: imageTag,
};
const compose = ["compose", "-p", project, "--profile", "experiment"];

let tornDown: Promise<void> | undefined;
function tearDown(): Promise<void> {
  tornDown ??= (async () => {
    console.log(`\nTearing down ${project}`);
    await run("docker", [...compose, "down", "--volumes", "--remove-orphans"], stackEnv).catch(
      (error: unknown) => console.error(error),
    );
    await run("docker", ["image", "rm", `reckon-app:${imageTag}`], stackEnv).catch(
      (error: unknown) => console.error(error),
    );
  })();
  return tornDown;
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void tearDown().then(() => process.exit(130));
  });
}

const scenarios = join(import.meta.dirname, "../scenarios");
const outcomes: { run: SuiteRun; failures: string[] }[] = [];
try {
  console.log(
    `Starting ${project} (postgres ${stackEnv.POSTGRES_PORT}, api ${stackEnv.API_PORT}, ` +
      `business mock ${stackEnv.BUSINESS_MOCK_PORT}, image reckon-app:${imageTag})`,
  );
  await run("docker", [...compose, "up", "--build", "--detach", "--wait"], stackEnv);
  const stack = connectToStack(stackEnv);
  try {
    const described = new Set<SuiteRun>();
    for (const suiteRun of selected) {
      const label = labelOf(suiteRun);
      if (suiteRun.description !== undefined && !described.has(suiteRun)) {
        described.add(suiteRun);
        console.log(`# ${label}: ${suiteRun.description}`);
      }
      const started = Date.now();
      let failures: string[];
      let observations: string[] = [];
      try {
        const loaded = await loadScenario(join(scenarios, `${suiteRun.scenario}.json`));
        const scenario = { ...loaded, expected: suiteRun.expected ?? loaded.expected };
        const result = await runScenario(scenario, stack.environment, suiteRun.options);
        failures = suiteRun.observeOnly ? [] : failuresOf(suiteRun, result);
        observations = observationsOf(result);
        const timings = result.faults
          .map((fault) => `${fault.faultPoint} ${JSON.stringify(fault.recovery)}`)
          .join("; ");
        const verdict = suiteRun.observeOnly ? "OBSERVED" : failures.length === 0 ? "PASS" : "FAIL";
        console.log(
          `${verdict} ${label} in ${((Date.now() - started) / 1000).toFixed(1)} s` +
            (timings === "" ? "" : `; recovery ms: ${timings}`),
        );
      } catch (error) {
        failures = [`could not run: ${error instanceof Error ? error.message : String(error)}`];
        console.log(`FAIL ${label}`);
      }
      for (const observation of observations) {
        console.log(`  * ${observation}`);
      }
      for (const failure of failures) {
        console.log(`  - ${failure}`);
      }
      outcomes.push({ run: suiteRun, failures });
    }
  } finally {
    await stack.close();
  }
} finally {
  await tearDown();
}

const failed = outcomes.filter((outcome) => outcome.failures.length > 0);
const observed = outcomes.filter(
  (outcome) => outcome.run.observeOnly === true && outcome.failures.length === 0,
).length;
const judged = selected.filter((suiteRun) => suiteRun.observeOnly !== true).length;
console.log(
  `\n${outcomes.length - failed.length - observed} of ${judged} scenario runs passed` +
    (observed === 0 ? "" : `; ${observed} observed without a verdict`),
);
process.exitCode = failed.length === 0 && outcomes.length === selected.length ? 0 : 1;
