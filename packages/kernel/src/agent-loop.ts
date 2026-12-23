import { canonicalHash, canonicalJson } from "@reckon/shared";
import { z } from "zod";
import { normalizedParameters, type ToolError, type ToolOutcome } from "./business-package.ts";
import type { ExecutionDb, ExecutionTx } from "./db/database.ts";
import { type ExternalWaitContext, waitForBusinessService } from "./external-wait.ts";
import {
  handOff,
  modelCallBudgetExceeded,
  modelOutputTruncated,
  modelOutputUnusable,
  retriesExhausted,
  writeOutcomeUnknown,
} from "./handoff.ts";
import { notExecuted, type Question } from "./interaction.ts";
import { checkpoint, type Lease, releaseLeases, releaseToCustomer } from "./lease.ts";
import type { ModelMessage, ModelRequest, ModelResponse, ModelToolCall } from "./model.ts";
import { callModel, type ModelCallContext, type ModelCallResult } from "./model-api-errors.ts";
import { runReadTool } from "./read-tool.ts";
import { listRecheckNotices, type RecheckContext, type RecheckNotice } from "./recheck.ts";
import { ReplayDivergenceError } from "./replay.ts";
import { ServiceUnavailableError } from "./retry.ts";
import { type ExecutionBudget, voidRun } from "./runs.ts";
import {
  appendStep,
  type ModelStep,
  type NewStep,
  readStepLog,
  type ToolStep,
  toolInputHash,
} from "./step-log.ts";
import { asStoredJson } from "./stored-json.ts";
import { notifyTask } from "./task-notifications.ts";
import {
  appendUserVisibleMessage,
  listUserVisibleMessages,
  type UserVisibleMessage,
} from "./tasks.ts";
import type { RegisteredTool, ToolRegistry } from "./tool-registry.ts";
import { keptSteps, readTurnReruns } from "./turn-reruns.ts";
import { inconclusive } from "./verification.ts";
import { runWriteTool, type WriteContext } from "./write-tool.ts";

export interface TurnContext extends WriteContext, ExternalWaitContext, ModelCallContext {
  systemPrompt: string;
  tools: ToolRegistry;
  assess: RecheckContext["assess"];
  executionBudget: ExecutionBudget;
}

interface TaskHistory {
  customerMessages: UserVisibleMessage[];
  steps: NewStep[];
  nextSeq: number;
  notices: RecheckNotice[];
}

export type TurnEnd = "waiting_user" | "waiting_external" | "handed_off" | "closed";

export async function runTurn(context: TurnContext): Promise<TurnEnd> {
  const history = await loadHistory(context.db, context.lease.taskId);
  try {
    return await continueTurn(context, history);
  } catch (error) {
    if (
      error instanceof ServiceUnavailableError &&
      context.arm.retriesRanOut(error).kind === "wait_external" &&
      !context.signal.aborted
    ) {
      return waitForBusinessService(context, history.nextSeq);
    }
    throw error;
  }
}

async function continueTurn(context: TurnContext, history: TaskHistory): Promise<TurnEnd> {
  const { db, lease, signal } = context;
  if (lease.needsRecovery) {
    const recovery = await context.arm.recover(context, history.steps);
    if (recovery.handedOff) {
      return "handed_off";
    }
    history.steps = recovery.steps;
    history.notices = await listRecheckNotices(db, lease.taskId);
  }
  const logged = (step: NewStep) => {
    history.steps.push(step);
    history.nextSeq = step.seq + 1;
  };
  for (;;) {
    signal.throwIfAborted();
    const [pendingCall, ...laterCalls] = nextPendingToolCalls(history.steps, lease.turn);
    if (pendingCall !== undefined) {
      const executed = await runToolCall(context, pendingCall, history.nextSeq);
      const { step, question } = executed;
      if (executed.handOff !== undefined) {
        const { reason, trigger } = executed.handOff;
        await checkpoint(db, lease, async (tx) => {
          await appendStep(tx, step);
          await handOff(tx, context, reason, trigger);
        });
        return "handed_off";
      }
      if (question === undefined) {
        await checkpoint(db, lease, (tx) => appendStep(tx, step));
        logged(step);
        continue;
      }
      const skipped = laterCalls.map((call, k) => notExecutedStep(lease, call, step.seq + 1 + k));
      await checkpoint(db, lease, async (tx) => {
        for (const logged of [step, ...skipped]) {
          await appendStep(tx, logged);
        }
        await question.record?.(tx, { taskId: lease.taskId, seq: step.seq });
        await appendUserVisibleMessage(tx, {
          taskId: lease.taskId,
          turn: lease.turn,
          seq: step.seq,
          role: "agent",
          content: question.content,
          payload: question.payload,
        });
        await releaseToCustomer(tx, lease);
      });
      return "waiting_user";
    }

    if (modelCallsOfTurn(history.steps, lease.turn) >= context.executionBudget.modelCallsPerTurn) {
      await checkpoint(db, lease, (tx) => handOff(tx, context, modelCallBudgetExceeded, null));
      return "handed_off";
    }
    const request = buildModelRequest(context, history);
    const seq = history.nextSeq;
    let called: ModelCallResult;
    try {
      called = await callModel(context, request, (retry) => draftPublisher(context, seq, retry));
    } catch (error) {
      if (!(error instanceof ReplayDivergenceError) || signal.aborted) {
        throw error;
      }
      const modelCall = modelCallsOfTurn(history.steps, lease.turn) + 1;
      await checkpoint(db, lease, (tx) => closeDiverged(tx, lease, modelCall, error));
      return "closed";
    }
    signal.throwIfAborted();
    if (!called.ok) {
      const { reason, modelApiError } = called;
      await checkpoint(db, lease, (tx) => handOff(tx, context, reason, null, { modelApiError }));
      return "handed_off";
    }
    const { response } = called;
    const unusable = unusableOutputReason(response);
    const step: ModelStep = {
      taskId: lease.taskId,
      seq,
      turn: lease.turn,
      kind: "model",
      status: unusable === undefined ? "ok" : "error",
      attempt: lease.version,
      inputHash: canonicalHash(request),
      output: response,
    };
    if (unusable !== undefined) {
      const { finishReason, model: identity } = response;
      await checkpoint(db, lease, async (tx) => {
        await appendStep(tx, step);
        await handOff(tx, context, unusable, null, {
          modelOutput: { finishReason, ...(identity === undefined ? {} : { model: identity }) },
        });
      });
      return "handed_off";
    }
    if (response.toolCalls.length > 0) {
      await checkpoint(db, lease, (tx) => appendStep(tx, step));
      logged(step);
      continue;
    }
    await checkpoint(db, lease, async (tx) => {
      await appendStep(tx, step);
      await appendUserVisibleMessage(tx, {
        taskId: lease.taskId,
        turn: lease.turn,
        seq: step.seq,
        role: "agent",
        content: response.content ?? "",
      });
      await releaseToCustomer(tx, lease);
    });
    return "waiting_user";
  }
}

function unusableOutputReason(response: ModelResponse): string | undefined {
  const { finishReason, model } = response;
  if (model !== undefined && model.served !== model.requested) {
    return modelOutputUnusable;
  }
  if (finishReason === "length") {
    return modelOutputTruncated;
  }
  return finishReason === "stop" || finishReason === "tool_calls" ? undefined : modelOutputUnusable;
}

async function closeDiverged(
  tx: ExecutionTx,
  lease: Lease,
  modelCall: number,
  divergence: ReplayDivergenceError,
): Promise<void> {
  if (lease.runId === null) {
    throw new Error(`Task ${lease.taskId} diverged from a recording without belonging to a run`);
  }
  await voidRun(tx, lease.runId, {
    taskId: lease.taskId,
    turn: lease.turn,
    modelCall,
    requestHash: divergence.requestHash,
  });
  await releaseLeases(tx, [lease.taskId], { state: "CLOSED" });
}

function draftPublisher(
  context: TurnContext,
  seq: number,
  retry: number,
): (text: string) => Promise<void> {
  const { db, lease } = context;
  const draft = {
    taskId: lease.taskId,
    turn: lease.turn,
    stepSeq: seq,
    attempt: lease.version,
    retry,
  };
  let index = 0;
  return async (text) => {
    await notifyTask(db, { kind: "draft", ...draft, index, text });
    index += 1;
    if (index === 1) {
      await context.onFaultPoint({ name: "mid_model_stream", taskId: lease.taskId });
    }
  };
}

async function loadHistory(db: ExecutionDb, taskId: string): Promise<TaskHistory> {
  const [messages, steps, reruns, notices] = await Promise.all([
    listUserVisibleMessages(db, taskId),
    readStepLog(db, taskId),
    readTurnReruns(db, taskId),
    listRecheckNotices(db, taskId),
  ]);
  return {
    customerMessages: messages.filter((m) => m.role === "customer"),
    steps: keptSteps(steps, reruns),
    nextSeq: Math.max(steps.at(-1)?.seq ?? 0, ...messages.map((m) => m.seq)) + 1,
    notices,
  };
}

function modelCallsOfTurn(steps: readonly NewStep[], turn: number): number {
  return steps.filter((step) => step.turn === turn && step.kind === "model").length;
}

function nextPendingToolCalls(steps: NewStep[], turn: number): ModelToolCall[] {
  const turnSteps = steps.filter((step) => step.turn === turn);
  const modelIndex = turnSteps.findLastIndex((step) => step.kind === "model");
  const modelStep = turnSteps[modelIndex];
  if (modelStep?.kind !== "model") {
    return [];
  }
  return modelStep.output.toolCalls.slice(turnSteps.length - 1 - modelIndex);
}

interface ExecutedToolCall {
  step: ToolStep;
  question?: Question;
  handOff?: { reason: string; trigger: string | null };
}

function failureBehind(reason: string): string | null {
  if (reason === writeOutcomeUnknown || reason === inconclusive.code) {
    return writeOutcomeUnknown;
  }
  return reason === retriesExhausted ? retriesExhausted : null;
}

type OutcomeOrHandOff = ToolOutcome | { ok: false; error: ToolError; handOff: true };

async function runToolCall(
  context: TurnContext,
  call: ModelToolCall,
  seq: number,
): Promise<ExecutedToolCall> {
  const { lease } = context;
  const parsed = parseToolCall(context.tools, call);
  if (!parsed.ok) {
    return { step: toolStep(lease, call, seq, call.arguments, parsed) };
  }
  const { tool, parameters } = parsed;
  if (tool.kind === "interaction") {
    const question = await tool.ask(parameters, {
      taskId: lease.taskId,
      customerId: lease.customerId,
      signal: context.signal,
      requestTimeoutMs: context.retryPolicy.requestTimeoutMs,
    });
    const outcome: ToolOutcome = { ok: true, value: question.result };
    return { step: toolStep(lease, call, seq, parameters, outcome), question };
  }
  const outcome = await handOffWhenRetriesRunOut(context, () =>
    tool.kind === "write"
      ? runWriteTool(context, tool, parameters)
      : runReadTool(context, tool, parameters),
  );
  if (tool.kind === "write" || "handOff" in outcome) {
    const step = toolStep(lease, call, seq, parameters, outcome);
    if (!("handOff" in outcome)) {
      return { step };
    }
    const reason = outcome.error.code;
    return { step, handOff: { reason, trigger: failureBehind(reason) } };
  }
  await context.onFaultPoint({
    name: "after_read_before_checkpoint",
    taskId: lease.taskId,
    tool: tool.name,
  });
  return { step: toolStep(lease, call, seq, parameters, outcome) };
}

async function handOffWhenRetriesRunOut(
  context: TurnContext,
  run: () => Promise<OutcomeOrHandOff>,
): Promise<OutcomeOrHandOff> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof ServiceUnavailableError)) {
      throw error;
    }
    const ranOut = context.arm.retriesRanOut(error);
    if (ranOut.kind === "wait_external") {
      throw error;
    }
    return { ok: false, error: ranOut.error, handOff: true };
  }
}

function toolStep(
  lease: Lease,
  call: ModelToolCall,
  seq: number,
  parameters: unknown,
  outcome: ToolOutcome,
): ToolStep {
  return {
    taskId: lease.taskId,
    seq,
    turn: lease.turn,
    kind: "tool",
    status: outcome.ok ? "ok" : "error",
    attempt: lease.version,
    inputHash: toolInputHash(call.name, parameters),
    input: { toolCallId: call.id, name: call.name, arguments: call.arguments },
    output: asStoredJson(outcome.ok ? outcome.value : { error: outcome.error }),
  };
}

function notExecutedStep(lease: Lease, call: ModelToolCall, seq: number): ToolStep {
  return toolStep(lease, call, seq, call.arguments, { ok: false, error: notExecuted });
}

type ParsedToolCall =
  | { ok: true; tool: RegisteredTool; parameters: unknown }
  | { ok: false; error: ToolError };

function parseToolCall(tools: ToolRegistry, call: ModelToolCall): ParsedToolCall {
  const tool = tools.find(call.name);
  if (tool === undefined) {
    return { ok: false, error: { code: "UNKNOWN_TOOL", message: `No tool named ${call.name}` } };
  }
  let json: unknown;
  try {
    json = JSON.parse(call.arguments);
  } catch {
    return { ok: false, error: { code: "INVALID_ARGUMENTS", message: "Arguments are not JSON" } };
  }
  const result = tool.parameters.safeParse(json);
  if (!result.success) {
    return {
      ok: false,
      error: { code: "INVALID_ARGUMENTS", message: z.prettifyError(result.error) },
    };
  }
  const parameters = tool.kind === "write" ? normalizedParameters(tool, result.data) : result.data;
  return { ok: true, tool, parameters };
}

function buildModelRequest(context: TurnContext, history: TaskHistory): ModelRequest {
  const messages: ModelMessage[] = [{ role: "system", content: context.systemPrompt }];
  for (const customerMessage of history.customerMessages) {
    messages.push({ role: "user", content: customerContent(customerMessage) });
    const notices = history.notices.filter((notice) => notice.turn === customerMessage.turn);
    for (const step of history.steps) {
      if (step.turn !== customerMessage.turn) {
        continue;
      }
      while (step.kind === "model" && notices[0] !== undefined && notices[0].afterSeq < step.seq) {
        messages.push(notices[0].message);
        notices.shift();
      }
      messages.push(
        step.kind === "model"
          ? { role: "assistant", content: step.output.content, toolCalls: step.output.toolCalls }
          : {
              role: "tool",
              toolCallId: step.input.toolCallId,
              content: canonicalJson(step.output),
            },
      );
    }
    messages.push(...notices.map((notice) => notice.message));
  }
  return { messages, tools: context.tools.definitions };
}

function customerContent(message: UserVisibleMessage): string {
  const { payload } = message;
  if (payload?.kind !== "confirmation") {
    return message.content;
  }
  const { tool, parameters } = payload;
  return canonicalJson({ message: message.content, confirmed: { tool, parameters } });
}
