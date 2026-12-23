import { canonicalHash } from "@reckon/shared";
import type { ArmBehaviour } from "./arm.ts";
import {
  requiresConfirmation,
  type ToolError,
  type ToolOutcome,
  type WriteOperationDeclaration,
  type WriteOutcome,
  type WriteRequest,
  type WriteToolDeclaration,
} from "./business-package.ts";
import { validConfirmation } from "./confirmations.ts";
import type { FaultPointHook } from "./fault-points.ts";
import { checkpoint } from "./lease.ts";
import { backOff, ServiceUnavailableError } from "./retry.ts";
import { asStoredJson } from "./stored-json.ts";
import { turnsWritesTookEffectIn } from "./timeline.ts";
import type { VerificationContext } from "./verification.ts";
import {
  listWriteIntents,
  prepareWriteIntent,
  replacePreparedParameters,
  transitionWriteIntent,
  type WriteIntent,
} from "./write-intents.ts";

export interface WriteContext extends VerificationContext {
  operationNamespace: string;
  arm: ArmBehaviour;
  writeDeadlineMs: number;
  onFaultPoint: FaultPointHook;
}

const confirmationRequired: ToolError = {
  code: "CONFIRMATION_REQUIRED",
  message: "需要用户确认：先用 request_confirmation 请顾客确认这组参数，顾客确认后再调用",
};

export type WriteToolOutcome = ToolOutcome | { ok: false; error: ToolError; handOff: true };

export async function runWriteTool(
  context: WriteContext,
  tool: WriteToolDeclaration,
  parameters: unknown,
): Promise<WriteToolOutcome> {
  const { db, lease } = context;
  const operations = identifiedOperations(context, tool, parameters);
  const intents = new Map(
    (await listWriteIntents(db, lease.taskId)).map((intent) => [intent.operationId, intent]),
  );
  if (requiresConfirmation(tool)) {
    const confirmation = await validConfirmation(db, lease.taskId, tool.name, parameters);
    if (confirmation === undefined) {
      return { ok: false, error: confirmationRequired };
    }
    const tookEffectIn = await turnsWritesTookEffectIn(db, lease.taskId);
    const doneBeforeConfirmed = operations.every(({ operationId }) => {
      const turn = tookEffectIn.get(operationId);
      return turn !== undefined && turn < confirmation.confirmedInTurn;
    });
    if (doneBeforeConfirmed) {
      const result = Object.fromEntries(
        operations.map(({ operation, operationId }) => [
          operation.name,
          intents.get(operationId)?.result,
        ]),
      );
      return { ok: false, error: { ...submittedAgain, result } };
    }
  }
  const results: Record<string, unknown> = {};
  const earlier: unknown[] = [];
  for (const { operation, operationId } of operations) {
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

interface IdentifiedOperation {
  operation: WriteOperationDeclaration;
  operationId: string;
}

function identifiedOperations(
  { operationNamespace }: WriteContext,
  tool: WriteToolDeclaration,
  parameters: unknown,
): IdentifiedOperation[] {
  const identified: IdentifiedOperation[] = [];
  for (const operation of tool.operations) {
    const previous = identified.at(-1);
    const operationId = canonicalHash(
      previous === undefined
        ? [operationNamespace, operation.name, tool.identity(parameters)]
        : [previous.operationId, operation.name],
    );
    identified.push({ operation, operationId });
  }
  return identified;
}

type OperationOutcome =
  | { ok: true; result: unknown }
  | { ok: false; error: ToolError }
  | { ok: false; error: ToolError; handOff: true };

const writeAlreadyDone = "WRITE_ALREADY_DONE";

const submittedAgain: ToolError = {
  code: writeAlreadyDone,
  message:
    "这不是办理失败：顾客这次确认之前，同一笔业务已经在本会话办好，这次没有再次提交。如实告诉顾客此前已经办好，并给出 result 里的单号（result 是当时的办理结果，不代表最新进度）；顾客想再办一笔，需要另开会话办理",
};

const alreadyDone: ToolError = {
  code: writeAlreadyDone,
  message: "这个写操作已按此前确认的参数生效，不能再用另一组参数提交",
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
  intent: WriteIntent | undefined;
}

function sameParameters(a: unknown, b: unknown): boolean {
  return canonicalHash(a) === canonicalHash(b);
}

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
        if (!sameParameters(intent.parameters, parameters)) {
          await checkpoint(db, lease, (tx) =>
            replacePreparedParameters(tx, { taskId: lease.taskId, operationId }, parameters),
          );
        }
        intent = await sendFrom("PREPARED");
        break;
      case "SENT":
      case "UNKNOWN": {
        const from = intent.state;
        const settled = await context.arm.settleUnknownOutcome(context, operation, intent, () =>
          sendFrom(from),
        );
        if ("handOff" in settled) {
          return { ok: false, error: settled.handOff, handOff: true };
        }
        intent = settled.intent;
        break;
      }
      case "VERIFIED_ABSENT":
        intent = await checkpoint(db, lease, (tx) =>
          transitionWriteIntent(
            tx,
            { taskId: lease.taskId, operationId },
            {
              from: "VERIFIED_ABSENT",
              to: "PREPARED",
              parameters,
            },
          ),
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

type SendableState = "PREPARED" | "SENT" | "UNKNOWN";

async function send(
  context: WriteContext,
  pending: PendingWrite,
  from: SendableState,
): Promise<WriteIntent> {
  const { db, lease, retryPolicy } = context;
  const { operation, operationId, parameters } = pending;
  let state = from;
  for (let attempt = 1; ; attempt++) {
    const deadline = context.clock.afterReal(context.writeDeadlineMs);
    const sending = state;
    await checkpoint(db, lease, (tx) =>
      transitionWriteIntent(
        tx,
        { taskId: lease.taskId, operationId },
        sending === "PREPARED"
          ? { from: "PREPARED", to: "SENT", deadline }
          : { from: sending, to: "SENT", deadline, parameters },
      ),
    );
    await context.onFaultPoint({
      name: "after_sent",
      taskId: lease.taskId,
      operation: operation.name,
      operationId,
    });
    const outcome = await sendWithTimeout(context, operation, {
      parameters,
      operationId,
      deadline,
    });
    switch (outcome.status) {
      case "done": {
        const result = asStoredJson(outcome.result);
        const confirmed = await checkpoint(db, lease, (tx) =>
          transitionWriteIntent(
            tx,
            { taskId: lease.taskId, operationId },
            { from: "SENT", to: "CONFIRMED", result },
          ),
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
          transitionWriteIntent(
            tx,
            { taskId: lease.taskId, operationId },
            { from: "SENT", to: "REJECTED", error },
          ),
        );
      }
      case "parameter_mismatch": {
        const { error } = outcome;
        return checkpoint(db, lease, (tx) =>
          transitionWriteIntent(
            tx,
            { taskId: lease.taskId, operationId },
            { from: "SENT", to: "HANDOFF", error },
          ),
        );
      }
      case "unknown": {
        const unknown = await checkpoint(db, lease, (tx) =>
          transitionWriteIntent(
            tx,
            { taskId: lease.taskId, operationId },
            { from: "SENT", to: "UNKNOWN" },
          ),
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
          transitionWriteIntent(
            tx,
            { taskId: lease.taskId, operationId },
            { from: "SENT", to: "PREPARED", deadline: null },
          ),
        );
        state = "PREPARED";
        if (attempt >= retryPolicy.maxAttempts) {
          throw new ServiceUnavailableError(operation.name, attempt, outcome.error);
        }
        await backOff({ retryPolicy, clock: context.clock }, attempt);
        break;
      }
      case "deadline_exceeded": {
        state = "SENT";
        if (attempt >= retryPolicy.maxAttempts) {
          throw new ServiceUnavailableError(operation.name, attempt, outcome.error);
        }
        await backOff({ retryPolicy, clock: context.clock }, attempt);
      }
    }
  }
}

async function sendWithTimeout(
  context: WriteContext,
  operation: WriteOperationDeclaration,
  request: Omit<WriteRequest, "signal">,
): Promise<WriteOutcome> {
  const timeout = AbortSignal.timeout(context.retryPolicy.requestTimeoutMs);
  try {
    return await operation.send({ ...request, signal: timeout });
  } catch (error) {
    if (!timeout.aborted) {
      throw error;
    }
    return { status: "unknown" };
  }
}
