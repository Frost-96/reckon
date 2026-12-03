import { canonicalHash, canonicalJson } from "@reckon/shared";
import { z } from "zod";
import { normalizedParameters, type ToolError, type ToolOutcome } from "./business-package.ts";
import type { ExecutionDb } from "./db/database.ts";
import { type ExternalWaitContext, waitForBusinessService } from "./external-wait.ts";
import {
  handOff,
  modelCallBudgetExceeded,
  retriesExhausted,
  writeOutcomeUnknown,
} from "./handoff.ts";
import { notExecuted, type Question } from "./interaction.ts";
import { checkpoint, type Lease, releaseToCustomer } from "./lease.ts";
import type { ModelClient, ModelMessage, ModelRequest, ModelToolCall } from "./model.ts";
import { runReadTool } from "./read-tool.ts";
import { listRecheckNotices, type RecheckContext, type RecheckNotice } from "./recheck.ts";
import { recover } from "./recovery.ts";
import { ServiceUnavailableError } from "./retry.ts";
import type { ExecutionBudget } from "./runs.ts";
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

export interface TurnContext extends WriteContext, ExternalWaitContext {
  systemPrompt: string;
  tools: ToolRegistry;
  assess: RecheckContext["assess"];
  model: ModelClient;
  // The run's, the same for every arm: a turn that would go past it is handed off instead.
  executionBudget: ExecutionBudget;
}

interface TaskHistory {
  customerMessages: UserVisibleMessage[];
  // The steps the context is built from: the log without the steps turn reruns discarded.
  steps: NewStep[];
  // Discarded steps keep their seqs, so the next seq follows the whole log, and every message:
  // the kernel's notice of a wait takes a seq no step takes.
  nextSeq: number;
  // What rechecks told the model, each in its turn after the step it follows.
  notices: RecheckNotice[];
}

// How a turn ended: waiting for the customer, waiting for the business service, or handed over
// to a human.
export type TurnEnd = "waiting_user" | "waiting_external" | "handed_off";

// Runs the lease holder's current turn until the agent replies to the customer or asks them
// something. Progress comes from the step log, so a turn resumes after the last logged step.
// When the business service stays unavailable through the retry policy, the turn waits for it
// instead, apart from handoff_on_failure (arm C), which hands the task off.
export async function runTurn(context: TurnContext): Promise<TurnEnd> {
  const history = await loadHistory(context.db, context.lease.taskId);
  try {
    return await continueTurn(context, history);
  } catch (error) {
    if (
      error instanceof ServiceUnavailableError &&
      context.arm !== "handoff_on_failure" &&
      !context.signal.aborted
    ) {
      return waitForBusinessService(context, history.nextSeq);
    }
    throw error;
  }
}

async function continueTurn(context: TurnContext, history: TaskHistory): Promise<TurnEnd> {
  const { db, lease, model, signal } = context;
  if (lease.needsRecovery) {
    const recovery = await recover(context, history.steps);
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
        // The model is not called again: the call's outcome is logged as the turn's last step.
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
      // The call, the results of the calls it cut off and the question land together.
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
    const response = await model.complete(request, {
      signal,
      onTextDelta: draftPublisher(context, seq),
    });
    signal.throwIfAborted();
    const step: ModelStep = {
      taskId: lease.taskId,
      seq,
      turn: lease.turn,
      kind: "model",
      status: "ok",
      attempt: lease.version,
      inputHash: canonicalHash(request),
      output: response,
    };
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

// Pushes the text of the model call that will be logged as step `seq` as it streams in.
function draftPublisher(context: TurnContext, seq: number): (text: string) => Promise<void> {
  const { db, lease } = context;
  const draft = { taskId: lease.taskId, turn: lease.turn, stepSeq: seq, attempt: lease.version };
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

// The model calls the turn has made, as far as its context goes (a rerun starts it over).
function modelCallsOfTurn(steps: readonly NewStep[], turn: number): number {
  return steps.filter((step) => step.turn === turn && step.kind === "model").length;
}

// The calls of the turn's latest model step that have no tool step yet. Tool steps follow
// their model step in call order, so the count of tool steps after it is the next call's index.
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
  // Set when the call ended the turn to wait for the customer.
  question?: Question;
  // Set when the call hands the task over to a human: why, and the failure behind it if any.
  handOff?: { reason: string; trigger: string | null };
}

// The failure that set off a handoff a tool call ends in. Verification is only ever of a write
// left without an answer, so one that cannot tell was set off by that.
function failureBehind(reason: string): string | null {
  if (reason === writeOutcomeUnknown || reason === inconclusive.code) {
    return writeOutcomeUnknown;
  }
  return reason === retriesExhausted ? retriesExhausted : null;
}

// A tool's outcome, or the task going to a human instead of the model being told.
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
    const question = tool.ask(parameters);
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

// The other arms wait for the business service when it stays unavailable through the retry
// policy (see runTurn); handoff_on_failure hands the task off instead. It has nothing to
// verify first: a write turned away was certainly not committed, and under this arm no write is
// left without an answer while a turn goes on (an unknown outcome is handed off at once).
async function handOffWhenRetriesRunOut(
  context: TurnContext,
  run: () => Promise<OutcomeOrHandOff>,
): Promise<OutcomeOrHandOff> {
  try {
    return await run();
  } catch (error) {
    if (context.arm !== "handoff_on_failure" || !(error instanceof ServiceUnavailableError)) {
      throw error;
    }
    const message = `业务服务持续不可用：${error.target} 尝试 ${error.attempts} 次均未成功，已转人工`;
    return { ok: false, error: { code: retriesExhausted, message }, handOff: true };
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
    // In its stored JSON form, so the live context equals the one rebuilt from the log.
    output: asStoredJson(outcome.ok ? outcome.value : { error: outcome.error }),
  };
}

function notExecutedStep(lease: Lease, call: ModelToolCall, seq: number): ToolStep {
  return toolStep(lease, call, seq, call.arguments, { ok: false, error: notExecuted });
}

type ParsedToolCall =
  | { ok: true; tool: RegisteredTool; parameters: unknown }
  | { ok: false; error: ToolError };

// A call the kernel cannot run goes back to the model as a structured error, not to the tool.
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
    // A notice goes before the turn's first model step after it: past the step it follows and the
    // results of that model step's calls.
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

// A confirmation reaches the model together with what the customer confirmed.
function customerContent(message: UserVisibleMessage): string {
  const { payload } = message;
  if (payload?.kind !== "confirmation") {
    return message.content;
  }
  const { tool, parameters } = payload;
  return canonicalJson({ message: message.content, confirmed: { tool, parameters } });
}
