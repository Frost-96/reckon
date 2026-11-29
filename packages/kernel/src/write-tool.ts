import { canonicalHash } from "@reckon/shared";
import type {
  ToolError,
  ToolOutcome,
  WriteOperationDeclaration,
  WriteOutcome,
  WriteRequest,
  WriteToolDeclaration,
} from "./business-package.ts";
import { hasValidConfirmation } from "./confirmations.ts";
import type { FaultPointHook } from "./fault-points.ts";
import { checkpoint } from "./lease.ts";
import { asStoredJson } from "./stored-json.ts";
import { type VerificationContext, verifyWriteIntent } from "./verification.ts";
import {
  listWriteIntents,
  prepareWriteIntent,
  replacePreparedParameters,
  transitionWriteIntent,
  type WriteIntent,
} from "./write-intents.ts";

export interface WriteContext extends VerificationContext {
  // Δ: how long the business service has to commit a write before it must refuse it.
  writeDeadlineMs: number;
  // How long to wait for a write's response before its outcome counts as unknown.
  writeTimeoutMs: number;
  onFaultPoint: FaultPointHook;
}

const confirmationRequired: ToolError = {
  code: "CONFIRMATION_REQUIRED",
  message: "需要用户确认：先用 request_confirmation 请顾客确认这组参数，顾客确认后再调用",
};

export type WriteToolOutcome =
  | ToolOutcome
  // An operation's intent was handed off: the task goes to a human, the model is not told.
  | { ok: false; error: ToolError; handOff: true };

// Runs a write tool's operations in order, each through its own write intent. The tool's
// parameters are already normalized (parsed by its schema).
export async function runWriteTool(
  context: WriteContext,
  tool: WriteToolDeclaration,
  parameters: unknown,
): Promise<WriteToolOutcome> {
  const { db, lease } = context;
  if (!(await hasValidConfirmation(db, lease.taskId, tool.name, parameters))) {
    return { ok: false, error: confirmationRequired };
  }
  const intents = new Map(
    (await listWriteIntents(db, lease.taskId)).map((intent) => [intent.operationId, intent]),
  );
  const results: Record<string, unknown> = {};
  const earlier: unknown[] = [];
  let operationId: string | undefined;
  for (const operation of tool.operations) {
    // ADR 0003: a later operation's ID derives from the one before, not from its result.
    operationId =
      operationId === undefined
        ? canonicalHash([lease.taskId, operation.name, tool.identity(parameters)])
        : canonicalHash([operationId, operation.name]);
    const outcome = await write(context, {
      tool: tool.name,
      operation,
      operationId,
      parameters: asStoredJson(
        operation.parameters(parameters, { customerId: lease.customerId, earlier }),
      ),
      intent: intents.get(operationId),
    });
    if (!outcome.ok) {
      return { ...outcome, error: { ...outcome.error, operation: operation.name } };
    }
    earlier.push(outcome.result);
    results[operation.name] = outcome.result;
  }
  return { ok: true, value: results };
}

type OperationOutcome =
  | { ok: true; result: unknown }
  | { ok: false; error: ToolError }
  | { ok: false; error: ToolError; handOff: true };

const alreadyDone: ToolError = {
  code: "WRITE_ALREADY_DONE",
  message: "这个写操作已按此前确认的参数生效，不能再用另一组参数提交",
};

interface PendingWrite {
  tool: string;
  operation: WriteOperationDeclaration;
  operationId: string;
  parameters: unknown;
  // The intent an earlier attempt of this call left behind, if any.
  intent: WriteIntent | undefined;
}

function sameParameters(a: unknown, b: unknown): boolean {
  return canonicalHash(a) === canonicalHash(b);
}

// Moves the operation's intent along the state machine, one persisted transition at a time,
// until its outcome is settled.
async function write(context: WriteContext, pending: PendingWrite): Promise<OperationOutcome> {
  const { db, lease } = context;
  const { operation, operationId, parameters } = pending;
  let intent = pending.intent;
  if (intent === undefined) {
    intent = await checkpoint(db, lease, (tx) =>
      prepareWriteIntent(tx, {
        operationId,
        taskId: lease.taskId,
        tool: pending.tool,
        operation: operation.name,
        parameters,
      }),
    );
    await context.onFaultPoint({
      name: "after_prepared",
      taskId: lease.taskId,
      operation: operation.name,
      operationId,
    });
  }
  for (;;) {
    switch (intent.state) {
      case "PREPARED":
        // Nothing under this operation ID exists yet, so the newly confirmed parameters take
        // the place of the old ones.
        if (!sameParameters(intent.parameters, parameters)) {
          await checkpoint(db, lease, (tx) =>
            replacePreparedParameters(tx, operationId, parameters),
          );
        }
        intent = await send(context, pending);
        break;
      case "SENT":
      case "UNKNOWN":
        intent = await verifyWriteIntent(context, operation, intent);
        break;
      case "VERIFIED_ABSENT":
        // It never took effect, so it goes out again under its original operation ID.
        intent = await checkpoint(db, lease, (tx) =>
          transitionWriteIntent(tx, operationId, {
            from: "VERIFIED_ABSENT",
            to: "PREPARED",
            parameters,
          }),
        );
        break;
      case "CONFIRMED":
      case "VERIFIED_DONE":
        return sameParameters(intent.parameters, parameters)
          ? { ok: true, result: intent.result }
          : { ok: false, error: alreadyDone };
      case "REJECTED":
        if (intent.error === null) {
          throw new Error(`Rejected write intent ${operationId} has no rejection recorded`);
        }
        return { ok: false, error: intent.error };
      case "HANDOFF":
        if (intent.error === null) {
          throw new Error(`Write intent ${operationId} was handed off without a reason`);
        }
        return { ok: false, error: intent.error, handOff: true };
      default:
        throw new Error(
          `Write intent ${operationId} is ${intent.state}; resuming it is not supported yet`,
        );
    }
  }
}

// Sends a PREPARED intent's write with a fresh deadline and records what came of it.
async function send(context: WriteContext, pending: PendingWrite): Promise<WriteIntent> {
  const { db, lease } = context;
  const { operation, operationId, parameters } = pending;
  const deadline = new Date(context.now().getTime() + context.writeDeadlineMs);
  await checkpoint(db, lease, (tx) =>
    transitionWriteIntent(tx, operationId, { from: "PREPARED", to: "SENT", deadline }),
  );
  const outcome = await sendWithTimeout(context, operation, { parameters, operationId, deadline });
  switch (outcome.status) {
    case "done": {
      const result = asStoredJson(outcome.result);
      const confirmed = await checkpoint(db, lease, (tx) =>
        transitionWriteIntent(tx, operationId, { from: "SENT", to: "CONFIRMED", result }),
      );
      await context.onFaultPoint({
        name: "after_write_confirmed",
        taskId: lease.taskId,
        operation: operation.name,
        operationId,
      });
      return confirmed;
    }
    case "rejected": {
      const { error } = outcome;
      return checkpoint(db, lease, (tx) =>
        transitionWriteIntent(tx, operationId, { from: "SENT", to: "REJECTED", error }),
      );
    }
    case "parameter_mismatch": {
      const { error } = outcome;
      return checkpoint(db, lease, (tx) =>
        transitionWriteIntent(tx, operationId, { from: "SENT", to: "HANDOFF", error }),
      );
    }
    case "unknown":
      return checkpoint(db, lease, (tx) =>
        transitionWriteIntent(tx, operationId, { from: "SENT", to: "UNKNOWN" }),
      );
  }
}

// A response that does not come within the timeout counts as lost.
async function sendWithTimeout(
  context: WriteContext,
  operation: WriteOperationDeclaration,
  request: Omit<WriteRequest, "signal">,
): Promise<WriteOutcome> {
  const timeout = AbortSignal.timeout(context.writeTimeoutMs);
  try {
    return await operation.send({ ...request, signal: AbortSignal.any([context.signal, timeout]) });
  } catch (error) {
    if (context.signal.aborted || !timeout.aborted) {
      throw error;
    }
    return { status: "unknown" };
  }
}
