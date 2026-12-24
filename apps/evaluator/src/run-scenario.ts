import { setTimeout as sleep } from "node:timers/promises";
import type { Message, TimelineEvent } from "@reckon/api/task-wire";
import type { IdempotencyMode } from "@reckon/business-mock/settings";
import type { OutcomeCategory } from "@reckon/experiment";
import {
  type Arm,
  createRun,
  type DispositionKind,
  type ExecutionDb,
  type ExternalWaitInput,
  getHandoff,
  getRun,
  type HandoffInfo,
  type LeaseTiming,
  listRechecks,
  listTurnReruns,
  listWriteIntents,
  type ModelConfig,
  type PlannedFault,
  pinnedModel,
  type ReplayDivergence,
  type RetryPolicyInput,
  type Run,
  type TurnRerun,
  tookEffect,
  type WriteIntent,
  type WriteIntentState,
} from "@reckon/kernel";
import { canonicalJson, realDuration, startLogicalClock } from "@reckon/shared";
import {
  type AssertionResult,
  type BusinessReader,
  checkBusinessAssertions,
  checkHandoffConsistency,
  type HandoffConsistency,
} from "./business-assertions.ts";
import { type BusinessChangeReport, changeBusinessDuringFault } from "./business-changes.ts";
import {
  applyBusinessFaults,
  type BusinessFaultReport,
  type BusinessFaults,
  reportBusinessFaults,
} from "./business-faults.ts";
import { type DraftRecord, viewOf } from "./customer-view.ts";
import { configureBusinessMock, resetBusinessMock, type TaskApi, taskApi } from "./http.ts";
import { type ModelUsageReport, reportModelUsage } from "./model-usage.ts";
import type { RecordingFile } from "./recording-file.ts";
import { type FaultReport, reportTakeovers } from "./recovery-timings.ts";
import { businessFixture, type Scenario } from "./scenario.ts";
import { type Conversation, converse } from "./simulated-user.ts";
import { reportStalls } from "./stall-report.ts";
import { followTask, type TaskStream } from "./task-stream.ts";
import { auditWrites, type WriteAudit } from "./write-audit.ts";

export interface ScenarioEnvironment {
  taskApiUrl: string;
  businessMockUrl: string;
  executionDb: ExecutionDb;
  business: BusinessReader;
  now?: () => Date;
  pollIntervalMs?: number;
  turnTimeoutMs?: number;
}

export type RunModel = { kind: "real" } | { kind: "replay"; recording: RecordingFile };

export class RecordingOfAnotherScenarioError extends Error {
  constructor(recorded: string, scenario: string) {
    super(`The recording is of scenario ${recorded}, not ${scenario}`);
    this.name = "RecordingOfAnotherScenarioError";
  }
}

export interface RunOptions {
  model?: RunModel;
  arm?: Arm;
  faultPlan?: PlannedFault[];
  businessFaults?: BusinessFaults;
  checkFee?: boolean;
  idempotencyMode?: IdempotencyMode;
  retryPolicy?: RetryPolicyInput;
  externalWait?: ExternalWaitInput;
  clockRate?: number;
  lease?: LeaseTiming;
  watchStream?: boolean;
}

export interface HandoffReport extends HandoffConsistency {
  info: HandoffInfo;
  summary: string;
}

export interface RecheckReport {
  turn: number;
  reads: number;
  changed: string[];
  disposition: DispositionKind;
  reason: string | null;
}

export interface StreamReport {
  consistent: boolean;
  drafts: DraftRecord[];
  timeline: { consistent: boolean; received: number };
}

export interface ScenarioResult {
  scenario: string;
  runId: string;
  arm: Arm;
  demo: boolean;
  passed: boolean;
  voided: ReplayDivergence | null;
  outcome: { expected: OutcomeCategory; actual: OutcomeCategory | null; achieved: boolean };
  conversation: Conversation;
  assertions: AssertionResult[];
  faults: FaultReport[];
  unplannedTakeovers: number;
  businessFaults: BusinessFaultReport[];
  businessChanges?: BusinessChangeReport;
  rejections: { operation: string; code: string }[];
  rechecks: RecheckReport[];
  modelUsage: ModelUsageReport;
  turnReruns: TurnRerun[];
  writeIntents: { operation: string; state: WriteIntentState }[];
  writes: WriteAudit;
  handoff: HandoffReport | null;
  stream?: StreamReport;
}

export interface PreparedRun {
  run: Run;
  faultPlan: PlannedFault[];
  businessFaults: BusinessFaults;
}

export async function prepareRun(
  scenario: Scenario,
  environment: ScenarioEnvironment,
  options: RunOptions = {},
): Promise<PreparedRun> {
  const now = environment.now ?? (() => new Date());
  const faultPlan = options.faultPlan ?? [];
  const { model, businessStart } = runModel(scenario, options.model, now());
  await resetBusinessMock(environment.businessMockUrl, {
    seed: scenario.seed,
    fixture: businessFixture(scenario.business, businessStart),
  });
  const clock =
    options.clockRate === undefined && options.model === undefined
      ? undefined
      : { ...startLogicalClock(options.clockRate ?? 1), logicalStart: businessStart.toISOString() };
  const switches = {
    ...(options.checkFee === undefined ? {} : { checkFee: options.checkFee }),
    ...(options.idempotencyMode === undefined ? {} : { idempotencyMode: options.idempotencyMode }),
    ...(clock === undefined ? {} : { clock }),
  };
  if (Object.keys(switches).length > 0) {
    await configureBusinessMock(environment.businessMockUrl, switches);
  }
  const businessFaults = options.businessFaults ?? {};
  const businessService = await applyBusinessFaults(environment.businessMockUrl, businessFaults);
  const run = await createRun(environment.executionDb, {
    scenario: scenario.name,
    config: {
      model,
      seed: scenario.seed,
      faultPlan,
      businessService,
      ...(options.arm === undefined ? {} : { arm: options.arm }),
      ...(options.lease === undefined ? {} : { lease: options.lease }),
      ...(options.retryPolicy === undefined ? {} : { retryPolicy: options.retryPolicy }),
      ...(options.externalWait === undefined ? {} : { externalWait: options.externalWait }),
      ...(clock === undefined ? {} : { clock }),
    },
  });
  return { run, faultPlan, businessFaults };
}

function runModel(
  scenario: Scenario,
  chosen: RunModel | undefined,
  now: Date,
): { model: ModelConfig; businessStart: Date } {
  if (chosen === undefined) {
    return { model: { kind: "scripted", turns: scenario.model.turns }, businessStart: now };
  }
  if (chosen.kind === "real") {
    return { model: { kind: "real", model: pinnedModel }, businessStart: now };
  }
  const { scenario: recorded, businessStart, model, calls } = chosen.recording;
  if (recorded !== scenario.name) {
    throw new RecordingOfAnotherScenarioError(recorded, scenario.name);
  }
  return {
    model: { kind: "replay", recording: { model, calls } },
    businessStart: new Date(businessStart),
  };
}

export async function runScenario(
  scenario: Scenario,
  environment: ScenarioEnvironment,
  options: RunOptions = {},
): Promise<ScenarioResult> {
  const { run, faultPlan, businessFaults } = await prepareRun(scenario, environment, options);
  const changes = changeBusinessDuringFault(
    environment.executionDb,
    environment.businessMockUrl,
    run.id,
    scenario.businessChangesDuringFault,
  );
  const api = taskApi(environment.taskApiUrl);
  const watched: { stream?: TaskStream } = {};
  let conversation: Conversation;
  let stream: StreamReport | undefined;
  let businessChanges: BusinessChangeReport;
  try {
    conversation = await converse(api, scenario.simulatedUser, {
      runId: run.id,
      pollIntervalMs: environment.pollIntervalMs ?? 100,
      turnTimeoutMs: environment.turnTimeoutMs ?? 60_000,
      externalWaitMs: realDuration(run.config.clock, run.config.externalWait.maxWaitMs),
      ...(options.watchStream === true
        ? {
            onTaskCreated: async (taskId: string) => {
              watched.stream = await followTask(environment.taskApiUrl, taskId);
            },
          }
        : {}),
    });
    if (watched.stream !== undefined) {
      stream = await judgeStream(watched.stream, conversation, api);
    }
  } finally {
    await watched.stream?.close().catch(() => {});
    businessChanges = await changes.finish();
  }
  const assertions = await checkBusinessAssertions(
    environment.business.db,
    scenario.expected.business,
    othersAftersalesIds(scenario),
  );
  const stalls = await reportStalls(environment, run.id, conversation.taskId, faultPlan);
  const takeovers = await reportTakeovers(environment.executionDb, run.id, faultPlan);
  const faults = takeovers.faults.map((fault) => {
    const stall = stalls.get(fault.faultPoint);
    return stall === undefined ? fault : { ...fault, stall };
  });
  const businessFaultReports = await reportBusinessFaults(
    environment.businessMockUrl,
    businessFaults,
  );
  const handoff = await reportHandoff(environment, conversation);
  const rechecks = await listRechecks(environment.executionDb, conversation.taskId);
  const intents = await listWriteIntents(environment.executionDb, conversation.taskId);
  const writes = await auditWrites(
    environment.business.db,
    scenario.expected.business,
    othersAftersalesIds(scenario),
    intents,
  );
  const finished = await getRun(environment.executionDb, run.id);
  const voided = finished?.divergence ?? null;
  const actual = voided === null ? outcomeOf(conversation, intents) : null;
  const changed = scenario.businessChangesDuringFault.length > 0;
  const achieved = actual === scenario.expected.outcome;
  return {
    scenario: scenario.name,
    runId: run.id,
    arm: run.config.arm,
    demo: finished?.demo ?? false,
    passed:
      voided === null &&
      achieved &&
      assertions.every((result) => result.passed) &&
      faults.every((fault) => fault.fired && (fault.stall?.contained ?? true)) &&
      businessFaultReports.every((fault) => fault.hit) &&
      (handoff === null || handoff.consistent) &&
      (!changed || businessChanges.beforeTakeover) &&
      (stream === undefined || (stream.consistent && stream.timeline.consistent)),
    voided,
    outcome: { expected: scenario.expected.outcome, actual, achieved },
    conversation,
    assertions,
    faults,
    unplannedTakeovers: takeovers.unplannedTakeovers,
    businessFaults: businessFaultReports,
    ...(changed ? { businessChanges } : {}),
    rechecks: rechecks.map(({ turn, reads, changes: readChanges, disposition, reason }) => ({
      turn,
      reads: reads.length,
      changed: readChanges.map((change) => change.tool),
      disposition,
      reason: reason?.code ?? null,
    })),
    modelUsage: await reportModelUsage(environment.executionDb, run.id),
    turnReruns: await listTurnReruns(environment.executionDb, conversation.taskId),
    writeIntents: intents.map(({ operation, state }) => ({ operation, state })),
    writes,
    rejections: intents.flatMap(({ operation, state, error }) =>
      state === "REJECTED" && error !== null ? [{ operation, code: error.code }] : [],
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

function timelineOf(stream: TaskStream): TimelineEvent[] {
  return stream.events.flatMap((event) => (event.event === "timeline" ? [event.data] : []));
}

function inTimelineOrder(events: TimelineEvent[]): TimelineEvent[] {
  const byId = new Map(events.map((event) => [event.id, event]));
  return [...byId.values()].sort((a, b) => a.at.localeCompare(b.at) || a.id - b.id);
}

async function judgeStream(
  stream: TaskStream,
  conversation: Conversation,
  api: TaskApi,
): Promise<StreamReport> {
  const written: Message[] = conversation.messages;
  const giveUpAt = Date.now() + streamSettleMs;
  let listed = await api.listTimeline(conversation.taskId);
  while (
    (viewOf(stream.events).messages.length < written.length ||
      timelineOf(stream).length < listed.length) &&
    Date.now() < giveUpAt
  ) {
    await sleep(20);
    listed = await api.listTimeline(conversation.taskId);
  }
  await stream.close();
  const view = viewOf(stream.events);
  const received = inTimelineOrder(timelineOf(stream));
  return {
    consistent: view.draft === null && canonicalJson(view.messages) === canonicalJson(written),
    drafts: view.drafts,
    timeline: {
      consistent: canonicalJson(received) === canonicalJson(listed),
      received: received.length,
    },
  };
}

function othersAftersalesIds(scenario: Scenario): Set<string> {
  return new Set([
    ...scenario.business.aftersales.map((record) => record.id),
    ...scenario.businessChangesDuringFault.flatMap((change) =>
      change.kind === "other_application" ? [change.id] : [],
    ),
  ]);
}

function outcomeOf(conversation: Conversation, intents: WriteIntent[]): OutcomeCategory | null {
  if (conversation.ended === "task_ended" && conversation.taskState === "HANDED_OFF") {
    return "handed_off";
  }
  if (conversation.ended !== "script_completed") {
    return null;
  }
  const confirmed = conversation.messages.flatMap(({ role, payload }) =>
    role === "customer" && payload?.kind === "confirmation" ? [payload] : [],
  );
  if (confirmed.length === 0) {
    return "auto_completed";
  }
  if (intents.some((intent) => intent.state === "REJECTED")) {
    return "auto_completed";
  }
  const effective = intents.filter((intent) => tookEffect(intent.state) === true);
  if (effective.length === 0) {
    return "stopped";
  }
  const [first] = intents;
  if (first === undefined || effective.length < intents.length) {
    return null;
  }
  const writtenUnder = confirmed.findIndex(
    ({ tool, parameters }) => tool === first.tool && carries(first.parameters, parameters),
  );
  if (writtenUnder === -1) {
    return null;
  }
  return writtenUnder === 0 ? "auto_completed" : "reconfirmed";
}

function carries(written: unknown, confirmed: unknown): boolean {
  if (typeof written !== "object" || written === null) {
    return false;
  }
  if (typeof confirmed !== "object" || confirmed === null) {
    return false;
  }
  const fields = new Map(Object.entries(written));
  return Object.entries(confirmed).every(
    ([key, value]) => fields.has(key) && canonicalJson(fields.get(key)) === canonicalJson(value),
  );
}
