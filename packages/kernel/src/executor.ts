import { runTurn, type TurnEnd } from "./agent-loop.ts";
import { behaviourOf } from "./arm.ts";
import { businessClock } from "./business-clock.ts";
import type { BusinessPackage } from "./business-package.ts";
import type { ExecutionDb } from "./db/database.ts";
import type { FaultPointHook } from "./fault-points.ts";
import { checkWritesFirst } from "./handoff.ts";
import { claimTask, type Lease, LeaseLostError, renewLease } from "./lease.ts";
import type { ModelClient } from "./model.ts";
import {
  defaultExternalWait,
  defaultRetryPolicy,
  type ExternalWait,
  type RetryPolicy,
} from "./retry.ts";
import { defaultExecutionBudget, type ExecutionBudget, getRun } from "./runs.ts";
import { createToolRegistry } from "./tool-registry.ts";

export type ModelForTask = (task: {
  taskId: string;
  runId: string | null;
}) => ModelClient | Promise<ModelClient>;

export interface ExecutorOptions {
  db: ExecutionDb;
  owner: string;
  businessPackage: BusinessPackage;
  model: ModelClient | ModelForTask;
  leaseSeconds?: number;
  heartbeatIntervalMs?: number;
  now?: () => Date;
  writeDeadlineMs?: number;
  verificationMarginMs?: number;
  verificationRetryDelaysMs?: readonly number[];
  retryPolicy?: RetryPolicy;
  externalWait?: ExternalWait;
  executionBudget?: ExecutionBudget;
  onFaultPoint?: FaultPointHook;
  pollIntervalMs?: number;
  onError?: (error: unknown) => void;
}

export interface TurnOutcome {
  taskId: string;
  result: TurnEnd | "lease_lost";
}

export interface Executor {
  runOnce(): Promise<TurnOutcome | undefined>;
  start(): void;
  stop(): Promise<void>;
}

export function createExecutor(options: ExecutorOptions): Executor {
  const leaseSeconds = options.leaseSeconds ?? 10;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 3000;
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  const onError = options.onError ?? ((error: unknown) => console.error(error));
  const tools = createToolRegistry(options.businessPackage);
  const suggestNextStep =
    options.businessPackage.suggestNextStep?.bind(options.businessPackage) ?? checkWritesFirst;

  async function runClaimed(lease: Lease): Promise<TurnOutcome> {
    const controller = new AbortController();
    const heartbeat = startHeartbeat(
      () => renewLease(options.db, lease, leaseSeconds),
      heartbeatIntervalMs,
      () => controller.abort(new LeaseLostError(lease.taskId)),
      onError,
    );
    try {
      const model =
        typeof options.model === "function"
          ? await options.model({ taskId: lease.taskId, runId: lease.runId })
          : options.model;
      const run = lease.runId === null ? undefined : await getRun(options.db, lease.runId);
      const result = await runTurn({
        db: options.db,
        lease,
        arm: behaviourOf(run?.config.arm ?? "call_checkpoint"),
        systemPrompt: options.businessPackage.systemPrompt,
        suggestNextStep,
        tools,
        assess: options.businessPackage.assess?.bind(options.businessPackage),
        model,
        signal: controller.signal,
        clock: businessClock(run?.config.clock, options.now),
        writeDeadlineMs: options.writeDeadlineMs ?? 5000,
        verificationMarginMs: options.verificationMarginMs ?? 2000,
        verificationRetryDelaysMs: options.verificationRetryDelaysMs ?? [2000, 4000],
        retryPolicy: run?.config.retryPolicy ?? options.retryPolicy ?? defaultRetryPolicy,
        externalWait: run?.config.externalWait ?? options.externalWait ?? defaultExternalWait,
        executionBudget:
          run?.config.executionBudget ?? options.executionBudget ?? defaultExecutionBudget,
        onFaultPoint: options.onFaultPoint ?? (() => {}),
      });
      return { taskId: lease.taskId, result };
    } catch (error) {
      if (error instanceof LeaseLostError || controller.signal.aborted) {
        return { taskId: lease.taskId, result: "lease_lost" };
      }
      throw error;
    } finally {
      await heartbeat.stop();
    }
  }

  let previous: Promise<unknown> = Promise.resolve();
  function runOnce(): Promise<TurnOutcome | undefined> {
    const run = previous.then(async () => {
      const lease = await claimTask(options.db, options.owner, leaseSeconds);
      return lease === undefined ? undefined : runClaimed(lease);
    });
    previous = run.catch(() => {});
    return run;
  }

  let loop: Promise<void> | undefined;
  let stopping = false;
  let wake = () => {};
  async function poll(): Promise<void> {
    while (!stopping) {
      let outcome: TurnOutcome | undefined;
      try {
        outcome = await runOnce();
      } catch (error) {
        onError(error);
      }
      if (outcome === undefined && !stopping) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, pollIntervalMs);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
    }
  }

  return {
    runOnce,
    start() {
      if (loop === undefined) {
        stopping = false;
        loop = poll();
      }
    },
    async stop() {
      stopping = true;
      wake();
      await loop;
      loop = undefined;
    },
  };
}

function startHeartbeat(
  renew: () => Promise<boolean>,
  intervalMs: number,
  onLost: () => void,
  onError: (error: unknown) => void,
): { stop(): Promise<void> } {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let inFlight = Promise.resolve();
  const beat = () => {
    inFlight = (async () => {
      try {
        if (!(await renew())) {
          stopped = true;
          onLost();
          return;
        }
      } catch (error) {
        onError(error);
      }
      if (!stopped) {
        timer = setTimeout(beat, intervalMs);
      }
    })();
  };
  timer = setTimeout(beat, intervalMs);
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await inFlight;
    },
  };
}
