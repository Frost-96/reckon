import { canonicalHash } from "@reckon/shared";
import {
  requiresConfirmation,
  type ToolError,
  type ToolOutcome,
  type WriteOperationDeclaration,
  type WriteOutcome,
  type WriteRequest,
  type WriteToolDeclaration,
} from "./business-package.ts";
import { hasValidConfirmation } from "./confirmations.ts";
import type { FaultPointHook } from "./fault-points.ts";
import { writeOutcomeUnknown } from "./handoff.ts";
import { checkpoint } from "./lease.ts";
import { backOff, type RetryPolicy, ServiceUnavailableError } from "./retry.ts";
import type { Arm } from "./runs.ts";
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
  // The task's arm. no_verify sends a write whose outcome is unknown again instead of verifying it;
  // handoff_on_failure verifies it and then hands the task off.
  arm: Arm;
  // Δ: how long the business service has to commit a write before it must refuse it.
  writeDeadlineMs: number;
  // For requests the business service turns away or does not answer in time: its timeout is
  // how long a write waits for its response before the outcome counts as unknown.
  retryPolicy: RetryPolicy;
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
// parameters are already parsed by its schema and normalized.
export async function runWriteTool(
  context: WriteContext,
  tool: WriteToolDeclaration,
  parameters: unknown,
): Promise<WriteToolOutcome> {
  const { db, lease } = context;
  if (
    requiresConfirmation(tool) &&
    !(await hasValidConfirmation(db, lease.taskId, tool.name, parameters))
  ) {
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

const outcomeWasUnknown: ToolError = {
  code: writeOutcomeUnknown,
  message: "这个写操作没有收到应答，已核验并转人工",
};

const writeCancelled: ToolError = {
  code: "WRITE_CANCELLED",
  message: "恢复时复查发现业务条件已变化，处置为停止：这个写操作已作废，不会再提交",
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
  // A send left without an answer is sent again (after verifying it absent, or straight away in
  // no_verify), within the same bound as requests turned away.
  let sends = 0;
  const sendFrom = (from: SendableState) => {
    sends += 1;
    if (sends > context.retryPolicy.maxAttempts) {
      throw new ServiceUnavailableError(operation.name, sends - 1, "no answer to any send");
    }
    return send(context, pending, from);
  };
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
        intent = await sendFrom("PREPARED");
        break;
      case "SENT":
      case "UNKNOWN":
        if (context.arm === "no_verify") {
          intent = await sendFrom(intent.state);
          break;
        }
        intent = await verifyWriteIntent(context, operation, intent);
        // handoff_on_failure goes no further once a write's outcome was unknown: verified, the
        // task goes to a human, whatever verification found.
        if (context.arm === "handoff_on_failure" && intent.state !== "HANDOFF") {
          return { ok: false, error: outcomeWasUnknown, handOff: true };
        }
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
      case "CANCELLED":
        return { ok: false, error: writeCancelled };
      default:
        throw new Error(
          `Write intent ${operationId} is ${intent.state}; resuming it is not supported yet`,
        );
    }
  }
}

// PREPARED, or for the no_verify ablation also an intent whose last send has no known outcome.
type SendableState = "PREPARED" | "SENT" | "UNKNOWN";

// Sends the operation's write with a fresh deadline until the business service handles it or
// leaves it without an answer; requests it turns away are sent again within the retry policy.
async function send(
  context: WriteContext,
  pending: PendingWrite,
  from: SendableState,
): Promise<WriteIntent> {
  const { db, lease, retryPolicy } = context;
  const { operation, operationId, parameters } = pending;
  for (let attempt = 1; ; attempt++) {
    const deadline = new Date(context.now().getTime() + context.writeDeadlineMs);
    await checkpoint(db, lease, (tx) =>
      transitionWriteIntent(
        tx,
        operationId,
        attempt > 1 || from === "PREPARED"
          ? { from: "PREPARED", to: "SENT", deadline }
          : { from, to: "SENT", deadline, parameters },
      ),
    );
    const outcome = await sendWithTimeout(context, operation, {
      parameters,
      operationId,
      deadline,
    });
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
      case "unknown": {
        const unknown = await checkpoint(db, lease, (tx) =>
          transitionWriteIntent(tx, operationId, { from: "SENT", to: "UNKNOWN" }),
        );
        await context.onFaultPoint({
          name: "after_unknown",
          taskId: lease.taskId,
          operation: operation.name,
          operationId,
        });
        return unknown;
      }
      case "unavailable": {
        await checkpoint(db, lease, (tx) =>
          transitionWriteIntent(tx, operationId, { from: "SENT", to: "PREPARED", deadline: null }),
        );
        if (attempt >= retryPolicy.maxAttempts) {
          throw new ServiceUnavailableError(operation.name, attempt, outcome.error);
        }
        await backOff(retryPolicy, attempt, context.signal);
      }
    }
  }
}

// A response that does not come within the retry policy's timeout counts as lost.
async function sendWithTimeout(
  context: WriteContext,
  operation: WriteOperationDeclaration,
  request: Omit<WriteRequest, "signal">,
): Promise<WriteOutcome> {
  const timeout = AbortSignal.timeout(context.retryPolicy.requestTimeoutMs);
  try {
    return await operation.send({ ...request, signal: AbortSignal.any([context.signal, timeout]) });
  } catch (error) {
    if (context.signal.aborted || !timeout.aborted) {
      throw error;
    }
    return { status: "unknown" };
  }
}
