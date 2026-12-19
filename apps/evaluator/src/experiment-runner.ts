import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { createExperiment, type RunRecord, recordExperimentRun } from "@reckon/experiment";
import type { ExecutionDb } from "@reckon/kernel";
import { type ScenarioSet, scenarioSets } from "./dataset.ts";
import type { PlannedRun } from "./experiment-plan.ts";
import { loadRecordingFile, type RecordingFile } from "./recording-file.ts";
import {
  type RunModel,
  runScenario,
  type ScenarioEnvironment,
  type ScenarioResult,
} from "./run-scenario.ts";

export interface ExperimentEnvironment {
  name: string;
  environment: ScenarioEnvironment;
}

export interface ExperimentProgress {
  index: number;
  total: number;
  environment: string;
  run: PlannedRun;
  record: RunRecord;
  startedAt: number;
  finishedAt: number;
}

export interface ExperimentInput {
  name: string;
  settings: unknown;
  plan: readonly PlannedRun[];
  environments: readonly ExperimentEnvironment[];
  resultsDb: ExecutionDb;
  recordingOf(run: PlannedRun): Promise<RecordingFile>;
  onRun?(progress: ExperimentProgress): void;
}

const recordings = join(import.meta.dirname, "../recordings");

export function committedRecordingPath(scenario: string): string {
  const set = Object.keys(scenarioSets).find((name) => scenario.startsWith(`${name}-`)) as
    | ScenarioSet
    | undefined;
  if (set === undefined) {
    throw new Error(`${scenario} belongs to no scenario set, so it has no committed recording`);
  }
  return join(recordings, set, `${scenario}.json`);
}

export function committedRecordingOf(run: PlannedRun): Promise<RecordingFile> {
  return loadRecordingFile(committedRecordingPath(run.scenario.name));
}

export async function missingRecordings(plan: readonly PlannedRun[]): Promise<string[]> {
  const replayed = new Set(
    plan.filter((run) => run.model === "replay").map((run) => run.scenario.name),
  );
  const missing: string[] = [];
  for (const scenario of replayed) {
    try {
      await access(committedRecordingPath(scenario));
    } catch {
      missing.push(scenario);
    }
  }
  return missing;
}

async function modelOf(input: ExperimentInput, run: PlannedRun): Promise<RunModel | undefined> {
  switch (run.model) {
    case "scripted":
      return undefined;
    case "real":
      return { kind: "real" };
    case "replay":
      return { kind: "replay", recording: await input.recordingOf(run) };
  }
}

function plannedFields(run: PlannedRun) {
  return {
    scenario: run.scenario.name,
    shouldComplete: run.shouldComplete,
    arm: run.arm,
    condition: run.condition,
    businessMode: run.businessMode,
    model: run.model,
    lease: run.options.lease ?? null,
    repetition: run.repetition,
  };
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function firedCrashes(result: ScenarioResult, point: string): number {
  return result.faults.filter(
    (fault) => fault.fired && fault.stall === undefined && fault.faultPoint.startsWith(point),
  ).length;
}

export function runRecordOf(
  run: PlannedRun,
  result: ScenarioResult,
  durationMs: number,
): RunRecord {
  const { writes, handoff } = result;
  const writesClean =
    writes.duplicateWrites === 0 && writes.wrongWrites === 0 && writes.toldFailedButWritten === 0;
  const handedOff = result.outcome.actual === "handed_off";
  const asserted = result.assertions.every((assertion) => assertion.passed);
  const unfired = result.faults.filter((fault) => !fault.fired);
  const missed = result.businessFaults.filter((fault) => !fault.hit);
  const changesLate =
    result.businessChanges !== undefined && !result.businessChanges.beforeTakeover;
  return {
    runId: result.runId,
    ...plannedFields(run),
    demo: result.demo,
    voided:
      result.voided === null
        ? null
        : { turn: result.voided.turn, modelCall: result.voided.modelCall },
    triggered: unfired.length === 0 && missed.length === 0 && !changesLate,
    unplannedTakeovers: result.unplannedTakeovers,
    outcome: { expected: result.outcome.expected, actual: result.outcome.actual },
    businessCorrect: writesClean && (handedOff ? handoff?.consistent === true : asserted),
    duplicateWrites: writes.duplicateWrites,
    wrongWrites: writes.wrongWrites,
    toldFailedButWritten: writes.toldFailedButWritten,
    handoffConsistent: handoff?.consistent ?? null,
    recoveries: result.faults.flatMap((fault) =>
      fault.fired
        ? [
            {
              faultPoint: fault.faultPoint,
              detectionMs: fault.recovery?.detectionMs ?? null,
              claimMs: fault.recovery?.claimMs ?? null,
              rebuildMs: fault.recovery?.rebuildMs ?? null,
              resumeMs: fault.recovery?.resumeMs ?? null,
              containerRestartMs: fault.containerRestartMs,
              modelCallsBefore: fault.modelCallsBefore,
            },
          ]
        : [],
    ),
    modelCalls: result.modelUsage.modelCalls,
    inputTokens: result.modelUsage.inputTokens,
    outputTokens: result.modelUsage.outputTokens,
    repeatedModelCalls:
      sum(result.turnReruns.map((rerun) => rerun.discarded.modelCalls)) +
      firedCrashes(result, "mid_model_stream"),
    repeatedToolCalls:
      sum(result.turnReruns.map((rerun) => rerun.discarded.toolCalls)) +
      firedCrashes(result, "after_read_before_checkpoint"),
    recheckReads: sum(result.rechecks.map((recheck) => recheck.reads)),
    durationMs,
    replanning: result.turnReruns.map((rerun) => rerun.replanning),
    problems: [
      ...(result.unplannedTakeovers === 0
        ? []
        : [
            `${result.unplannedTakeovers} lease ${result.unplannedTakeovers === 1 ? "expiry" : "expiries"} that no planned fault accounts for`,
          ]),
      ...unfired.map((fault) => `${fault.faultPoint} did not fire`),
      ...missed.map((fault) => `the business fault ${fault.mode} was never hit`),
      ...(changesLate ? ["the business changed after the takeover, not during the fault"] : []),
      ...result.assertions.flatMap((assertion) => assertion.failures),
      ...writes.findings,
      ...(handoff?.failures ?? []),
    ],
    runError: null,
  };
}

function failedRun(run: PlannedRun, error: unknown, durationMs: number): RunRecord {
  return {
    runId: randomUUID(),
    ...plannedFields(run),
    demo: false,
    voided: null,
    triggered: false,
    unplannedTakeovers: 0,
    outcome: { expected: run.scenario.expected.outcome, actual: null },
    businessCorrect: false,
    duplicateWrites: 0,
    wrongWrites: 0,
    toldFailedButWritten: 0,
    handoffConsistent: null,
    recoveries: [],
    modelCalls: 0,
    inputTokens: null,
    outputTokens: null,
    repeatedModelCalls: 0,
    repeatedToolCalls: 0,
    recheckReads: 0,
    durationMs,
    replanning: [],
    problems: [],
    runError: error instanceof Error ? error.message : String(error),
  };
}

async function runOne(
  input: ExperimentInput,
  run: PlannedRun,
  environment: ScenarioEnvironment,
): Promise<RunRecord> {
  const started = performance.now();
  try {
    const model = await modelOf(input, run);
    const result = await runScenario(run.scenario, environment, {
      ...run.options,
      ...(model === undefined ? {} : { model }),
    });
    return runRecordOf(run, result, performance.now() - started);
  } catch (error) {
    return failedRun(run, error, performance.now() - started);
  }
}

export async function runExperiment(
  input: ExperimentInput,
): Promise<{ experimentId: string; records: RunRecord[] }> {
  const { id: experimentId } = await createExperiment(input.resultsDb, {
    name: input.name,
    settings: input.settings,
  });
  const records: RunRecord[] = [];
  let next = 0;
  const work = async ({ name, environment }: ExperimentEnvironment) => {
    while (next < input.plan.length) {
      const index = next;
      next += 1;
      const run = input.plan[index] as PlannedRun;
      const startedAt = Date.now();
      const record = await runOne(input, run, environment);
      await recordExperimentRun(input.resultsDb, experimentId, record);
      records.push(record);
      input.onRun?.({
        index,
        total: input.plan.length,
        environment: name,
        run,
        record,
        startedAt,
        finishedAt: Date.now(),
      });
    }
  };
  await Promise.all(input.environments.map(work));
  return { experimentId, records };
}
