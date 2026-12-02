import { setTimeout as sleep } from "node:timers/promises";
import {
  type Arm,
  createRun,
  type ExecutionDb,
  getHandoff,
  type HandoffInfo,
  listTurnReruns,
  listWriteIntents,
  type PlannedFault,
  type RetryPolicyInput,
  type TurnRerun,
  type WriteIntentState,
} from "@reckon/kernel";
import { canonicalJson } from "@reckon/shared";
import {
  type AssertionResult,
  type BusinessReader,
  checkBusinessAssertions,
  checkHandoffConsistency,
  type HandoffConsistency,
} from "./business-assertions.ts";
import {
  applyBusinessFaults,
  type BusinessFaultReport,
  type BusinessFaults,
  reportBusinessFaults,
} from "./business-faults.ts";
import { type DraftRecord, viewOf } from "./customer-view.ts";
import { type MessageView, resetBusinessMock, taskApi } from "./http.ts";
import { type ModelUsageReport, reportModelUsage } from "./model-usage.ts";
import { type FaultReport, reportFaults } from "./recovery-timings.ts";
import { businessFixture, type OutcomeCategory, type Scenario } from "./scenario.ts";
import { type Conversation, converse } from "./simulated-user.ts";
import { followTask, type TaskStream } from "./task-stream.ts";

export interface ScenarioEnvironment {
  taskApiUrl: string;
  // Its admin API must be enabled.
  businessMockUrl: string;
  // Where the run is recorded; the simulated user itself only uses the task API.
  executionDb: ExecutionDb;
  business: BusinessReader;
  // The run's start, from which the scenario's relative times are fixed.
  now?: () => Date;
  pollIntervalMs?: number;
  turnTimeoutMs?: number;
}

// How this run of the scenario is disturbed, how it recovers and what is watched.
export interface RunOptions {
  // call_checkpoint by default.
  arm?: Arm;
  // Where the executor serving the run drops itself, each point at most once.
  faultPlan?: PlannedFault[];
  // Fault modes of the business service during the run.
  businessFaults?: BusinessFaults;
  // The kernel's default unless given; the same for every arm of an experiment.
  retryPolicy?: RetryPolicyInput;
  // Follow the task's event stream as the customer's client would, and judge what it showed.
  watchStream?: boolean;
}

// What a handed-off task's human was given, and whether its write intents agree with the
// business database.
export interface HandoffReport extends HandoffConsistency {
  info: HandoffInfo;
  summary: string;
}

// What the customer following the task's event stream was shown.
export interface StreamReport {
  // At the end the view shows exactly the written conversation, each message once, and no draft.
  consistent: boolean;
  drafts: DraftRecord[];
}

export interface ScenarioResult {
  scenario: string;
  runId: string;
  arm: Arm;
  // The expected end category was reached, every business assertion holds, every planned fault
  // fired and every business fault mode hit the run (a run that was never disturbed proves
  // nothing about recovery), a handoff agrees with the business database, and a watched stream
  // ended consistent.
  passed: boolean;
  outcome: { expected: OutcomeCategory; actual: OutcomeCategory | null; achieved: boolean };
  conversation: Conversation;
  assertions: AssertionResult[];
  faults: FaultReport[];
  businessFaults: BusinessFaultReport[];
  modelUsage: ModelUsageReport;
  // Turn rerun arm only: each rerun, what it repeated, the earlier-turn volatile reads it relied
  // on without a recheck, and whether its replanned write kept the confirmed parameters
  // (the replanning deviation rate is deviated / (kept + deviated) over runs).
  turnReruns: TurnRerun[];
  // Where each write operation of the task ended: e.g. VERIFIED_DONE where verification found a
  // write whose response was lost, CONFIRMED where it was answered (also when sent again).
  writeIntents: { operation: string; state: WriteIntentState }[];
  // Only for a task that was handed off.
  handoff: HandoffReport | null;
  // Only when the stream was watched.
  stream?: StreamReport;
}

export async function runScenario(
  scenario: Scenario,
  environment: ScenarioEnvironment,
  options: RunOptions = {},
): Promise<ScenarioResult> {
  const now = environment.now ?? (() => new Date());
  const faultPlan = options.faultPlan ?? [];
  await resetBusinessMock(environment.businessMockUrl, {
    seed: scenario.seed,
    fixture: businessFixture(scenario.business, now()),
  });
  const businessFaults = options.businessFaults ?? {};
  const businessService = await applyBusinessFaults(environment.businessMockUrl, businessFaults);
  const run = await createRun(environment.executionDb, {
    scenario: scenario.name,
    config: {
      model: { kind: "scripted", turns: scenario.model.turns },
      faultPlan,
      businessService,
      ...(options.arm === undefined ? {} : { arm: options.arm }),
      ...(options.retryPolicy === undefined ? {} : { retryPolicy: options.retryPolicy }),
    },
  });
  const watched: { stream?: TaskStream } = {};
  let conversation: Conversation;
  let stream: StreamReport | undefined;
  try {
    conversation = await converse(taskApi(environment.taskApiUrl), scenario.simulatedUser, {
      runId: run.id,
      pollIntervalMs: environment.pollIntervalMs ?? 100,
      turnTimeoutMs: environment.turnTimeoutMs ?? 60_000,
      ...(options.watchStream === true
        ? {
            onTaskCreated: async (taskId: string) => {
              watched.stream = await followTask(environment.taskApiUrl, taskId);
            },
          }
        : {}),
    });
    if (watched.stream !== undefined) {
      stream = await judgeStream(watched.stream, conversation.messages);
    }
  } finally {
    await watched.stream?.close().catch(() => {});
  }
  const assertions = await checkBusinessAssertions(
    environment.business.db,
    scenario.expected.business,
    new Set(scenario.business.aftersales.map((record) => record.id)),
  );
  const faults = await reportFaults(environment.executionDb, run.id, faultPlan);
  const businessFaultReports = await reportBusinessFaults(
    environment.businessMockUrl,
    businessFaults,
  );
  const handoff = await reportHandoff(environment, conversation);
  const actual = outcomeOf(conversation);
  const achieved = actual === scenario.expected.outcome;
  return {
    scenario: scenario.name,
    runId: run.id,
    arm: run.config.arm,
    passed:
      achieved &&
      assertions.every((result) => result.passed) &&
      faults.every((fault) => fault.fired) &&
      businessFaultReports.every((fault) => fault.hit) &&
      (handoff === null || handoff.consistent) &&
      (stream === undefined || stream.consistent),
    outcome: { expected: scenario.expected.outcome, actual, achieved },
    conversation,
    assertions,
    faults,
    businessFaults: businessFaultReports,
    modelUsage: await reportModelUsage(environment.executionDb, run.id),
    turnReruns: await listTurnReruns(environment.executionDb, conversation.taskId),
    writeIntents: (await listWriteIntents(environment.executionDb, conversation.taskId)).map(
      ({ operation, state }) => ({ operation, state }),
    ),
    handoff,
    ...(stream === undefined ? {} : { stream }),
  };
}

async function reportHandoff(
  environment: ScenarioEnvironment,
  conversation: Conversation,
): Promise<HandoffReport | null> {
  if (conversation.taskState !== "HANDED_OFF") {
    return null;
  }
  const handoff = await getHandoff(environment.executionDb, conversation.taskId);
  if (handoff === undefined) {
    throw new Error(`Task ${conversation.taskId} was handed off without handoff information`);
  }
  const { info, summary } = handoff;
  const consistency = await checkHandoffConsistency(environment.business.db, info.writeIntents);
  return { info, summary, ...consistency };
}

const streamSettleMs = 5000;

// `written` is the conversation as the task API lists it at the end. Each message event trails
// the commit it announces, so the stream is read until it has caught up or time is up.
async function judgeStream(stream: TaskStream, written: MessageView[]): Promise<StreamReport> {
  const giveUpAt = Date.now() + streamSettleMs;
  while (viewOf(stream.events).messages.length < written.length && Date.now() < giveUpAt) {
    await sleep(20);
  }
  await stream.close();
  const view = viewOf(stream.events);
  return {
    consistent: view.draft === null && canonicalJson(view.messages) === canonicalJson(written),
    drafts: view.drafts,
  };
}

// reconfirmed and stopped cannot be told apart yet: they need the dispositions the kernel does
// not record yet.
function outcomeOf(conversation: Conversation): OutcomeCategory | null {
  if (conversation.ended === "script_completed") {
    return "auto_completed";
  }
  if (conversation.ended === "task_ended" && conversation.taskState === "HANDED_OFF") {
    return "handed_off";
  }
  return null;
}
