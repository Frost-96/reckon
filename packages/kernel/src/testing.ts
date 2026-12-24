import { requireEnv } from "@reckon/shared";
import { createTestDatabase } from "@reckon/shared/testing";
import pg from "pg";
import { z } from "zod";
import {
  type BusinessPackage,
  defineReadTool,
  defineWriteTool,
  type ToolError,
  type VerificationOutcome,
  type VerificationRequest,
  type WriteOutcome,
  type WriteRequest,
  type WriteToolDeclaration,
} from "./business-package.ts";
import { connectExecutionDb, type ExecutionDb, migrateExecutionDatabase } from "./db/database.ts";
import { createExecutor, type ExecutorOptions, type TurnOutcome } from "./executor.ts";
import { faultPointLabel, type PlannedFault, reachesPlannedFault } from "./fault-points.ts";
import type { ModelRequest } from "./model.ts";
import { createRun, type RunConfigInput } from "./runs.ts";
import { createScriptedModel, type ScriptedModel, type ScriptedStep } from "./scripted-model.ts";
import { createTask, postCustomerMessage } from "./tasks.ts";
import { expireLeases } from "./watchdog.ts";

export interface ExecutionTestDatabase {
  db: ExecutionDb;
  pool: pg.Pool;
  close(): Promise<void>;
}

export async function startExecutionTestDatabase(): Promise<ExecutionTestDatabase> {
  const database = await createTestDatabase(requireEnv("EXECUTION_DATABASE_URL"));
  const pool = new pg.Pool({ connectionString: database.url });
  await migrateExecutionDatabase(pool);
  return {
    db: connectExecutionDb(pool),
    pool,
    async close() {
      await pool.end();
      await database.drop();
    },
  };
}

export async function sweepUntilExpired(
  db: ExecutionDb,
  taskId: string,
  timeoutMs = 5000,
): Promise<void> {
  const giveUpAt = Date.now() + timeoutMs;
  while (!(await expireLeases(db)).some((lease) => lease.taskId === taskId)) {
    if (Date.now() > giveUpAt) {
      throw new Error(`The lease on task ${taskId} did not run out within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export type TurnOptions = Partial<Omit<ExecutorOptions, "db" | "businessPackage" | "model">>;

function scriptedExecutor(
  db: ExecutionDb,
  businessPackage: BusinessPackage,
  script: readonly ScriptedStep[],
  options: TurnOptions,
) {
  const model = createScriptedModel(script);
  const executor = createExecutor({ db, owner: "executor-1", businessPackage, model, ...options });
  return { model, executor };
}

export async function runTurnWith(
  db: ExecutionDb,
  businessPackage: BusinessPackage,
  script: readonly ScriptedStep[],
  options: TurnOptions = {},
): Promise<{ model: ScriptedModel; outcome: TurnOutcome | undefined }> {
  const { model, executor } = scriptedExecutor(db, businessPackage, script, options);
  const outcome = await executor.runOnce();
  return { model, outcome };
}

export interface CrashPoint extends Omit<PlannedFault, "effect"> {
  nth?: number;
}

export interface TurnCrash
  extends Omit<TurnOptions, "leaseSeconds" | "heartbeatIntervalMs" | "onFaultPoint"> {
  taskId: string;
  at: CrashPoint;
}

export async function crashTurnWith(
  db: ExecutionDb,
  businessPackage: BusinessPackage,
  script: readonly ScriptedStep[],
  { taskId, at: { nth = 1, ...fault }, ...options }: TurnCrash,
): Promise<{ model: ScriptedModel }> {
  const crash = new Error(`executor dropped at ${faultPointLabel(fault)}`);
  let reached = 0;
  const { model, executor } = scriptedExecutor(db, businessPackage, script, {
    ...options,
    leaseSeconds: 0.5,
    heartbeatIntervalMs: 100,
    onFaultPoint(point) {
      if (reachesPlannedFault(point, fault) && ++reached === nth) {
        throw crash;
      }
    },
  });
  const ending: unknown = await executor.runOnce().catch((error: unknown) => error);
  if (ending !== crash) {
    throw new Error(`The turn ended before it crashed at ${faultPointLabel(fault)} (#${nth})`, {
      cause: ending,
    });
  }
  await sweepUntilExpired(db, taskId);
  return { model };
}

export type RunSettingsInput = Omit<RunConfigInput, "model" | "faultPlan" | "businessService">;

export async function taskInRun(
  db: ExecutionDb,
  settings: RunSettingsInput,
  customerId = "C1",
): Promise<string> {
  const run = await createRun(db, {
    scenario: "test",
    config: { model: { kind: "scripted", turns: [] }, ...settings },
  });
  const task = await createTask(db, { customerId, runId: run.id });
  return task.id;
}

export async function taskWithMessage(
  db: ExecutionDb,
  content: string,
  settings?: RunSettingsInput,
): Promise<string> {
  const task =
    settings === undefined
      ? await createTask(db, { customerId: "C1" })
      : { id: await taskInRun(db, settings) };
  await postCustomerMessage(db, task.id, content);
  return task.id;
}

export function lastToolResult(request: ModelRequest | undefined): unknown {
  const message = request?.messages.at(-1);
  if (message?.role !== "tool") {
    throw new Error("The request does not end with a tool result");
  }
  return JSON.parse(message.content);
}

export function stockPackage(stock: Record<string, number>): {
  lookups: string[];
  businessPackage: BusinessPackage;
} {
  const lookups: string[] = [];
  const businessPackage: BusinessPackage = {
    systemPrompt: "You answer stock questions.",
    tools: [
      defineReadTool({
        kind: "read",
        name: "look_up_stock",
        description: "Current stock of one item",
        parameters: z.object({ sku: z.string() }),
        volatility: "volatile",
        async run({ sku }) {
          lookups.push(sku);
          const units = stock[sku];
          return units === undefined
            ? { ok: false, error: { code: "UNKNOWN_SKU", message: `No item ${sku}` } }
            : { ok: true, value: { sku, units } };
        },
      }),
      defineReadTool({
        kind: "read",
        name: "look_up_price",
        description: "List price of one item",
        parameters: z.object({ sku: z.string() }),
        volatility: "stable",
        async run({ sku }) {
          return { ok: true, value: { sku, cents: 100 } };
        },
      }),
    ],
  };
  return { lookups, businessPackage };
}

export interface SentWrite {
  operation: string;
  operationId: string;
  parameters: unknown;
  deadline: Date;
}

export interface AskedVerification {
  operation: string;
  operationId: string;
  at: Date;
}

export type Delivery = "answer" | "lose" | "hang" | "mismatch" | "late" | "fail";

export type VerificationFault = "unavailable" | "hang";

export interface BookingServiceOptions {
  delivery?: (operation: string, n: number) => Delivery;
  rejections?: Record<string, ToolError>;
  unavailable?: Record<string, number>;
  cannotTell?: (operation: string, n: number) => boolean;
  verificationFault?: (operation: string, n: number) => VerificationFault | undefined;
  onSend?: (operation: string) => Promise<void>;
  onVerify?: () => Promise<void>;
  tool?: Pick<WriteToolDeclaration<typeof bookingParameters>, "normalize" | "requiresConfirmation">;
}

const bookingParameters = z.object({
  roomId: z.string(),
  nights: z.int().positive().optional(),
  guest: z.string().trim().min(1).optional(),
});

const mismatch: ToolError = {
  code: "IDEMPOTENCY_KEY_PARAMETER_MISMATCH",
  message: "This idempotency key was used with different parameters",
};

const deadlineExceeded: ToolError = {
  code: "DEADLINE_EXCEEDED",
  message: "The request's deadline passed before it could be committed",
};

const serviceUnavailable: ToolError = {
  code: "SERVICE_UNAVAILABLE",
  message: "The service is temporarily unavailable; retry later",
};

function neverAnswering(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

export function bookingService({
  delivery = () => "answer",
  rejections = {},
  unavailable = {},
  cannotTell = () => false,
  verificationFault = () => undefined,
  onSend,
  onVerify,
  tool = {},
}: BookingServiceOptions = {}): {
  sent: SentWrite[];
  verifications: AskedVerification[];
  businessPackage: BusinessPackage;
} {
  const sent: SentWrite[] = [];
  const verifications: AskedVerification[] = [];
  const committed = new Map<string, { parameters: unknown; result: unknown }>();

  async function receive(
    operation: string,
    request: WriteRequest,
    result: () => unknown,
  ): Promise<WriteOutcome> {
    const { operationId, parameters, deadline, signal } = request;
    sent.push({ operation, operationId, parameters, deadline });
    const n = sent.filter((write) => write.operation === operation).length;
    await onSend?.(operation);
    if (n <= (unavailable[operation] ?? 0)) {
      return { status: "unavailable", error: serviceUnavailable };
    }
    const rejection = rejections[operation];
    if (rejection !== undefined) {
      return { status: "rejected", error: rejection };
    }
    const how = delivery(operation, n);
    if (how === "mismatch") {
      return { status: "parameter_mismatch", error: mismatch };
    }
    if (how === "late") {
      return { status: "deadline_exceeded", error: deadlineExceeded };
    }
    if (how === "hang") {
      return neverAnswering(signal);
    }
    if (!committed.has(operationId)) {
      committed.set(operationId, { parameters, result: result() });
    }
    if (how === "lose") {
      return { status: "unknown" };
    }
    if (how === "fail") {
      throw new Error("The connection broke in a way nobody classified");
    }
    return { status: "done", result: committed.get(operationId)?.result };
  }

  function verify(operation: string) {
    return async ({ operationId, signal }: VerificationRequest): Promise<VerificationOutcome> => {
      verifications.push({ operation, operationId, at: new Date() });
      await onVerify?.();
      const n = verifications.filter((asked) => asked.operation === operation).length;
      const fault = verificationFault(operation, n);
      if (fault === "hang") {
        return neverAnswering(signal);
      }
      if (fault === "unavailable") {
        return { status: "unavailable", error: serviceUnavailable };
      }
      if (cannotTell(operation, n)) {
        return { status: "inconclusive" };
      }
      const commit = committed.get(operationId);
      return commit === undefined
        ? { status: "absent" }
        : { status: "done", result: commit.result };
    };
  }

  const businessPackage: BusinessPackage = {
    systemPrompt: "You book rooms.",
    tools: [
      defineWriteTool({
        kind: "write",
        name: "book_room",
        description: "Hold a room and issue its voucher",
        parameters: bookingParameters,
        ...tool,
        identity: ({ roomId }) => ({ roomId }),
        operations: [
          {
            name: "hold_room",
            parameters: (booking, { customerId }) => ({ customerId, ...booking }),
            send: (request) =>
              receive("hold_room", request, () => ({
                holdId: `H-${request.operationId.slice(0, 8)}`,
              })),
            verify: verify("hold_room"),
          },
          {
            name: "issue_voucher",
            parameters: (_booking, { earlier }) => ({
              holdId: z.object({ holdId: z.string() }).parse(earlier[0]).holdId,
            }),
            send: (request) =>
              receive("issue_voucher", request, () => ({
                voucherId: `V-${request.operationId.slice(0, 8)}`,
              })),
            verify: verify("issue_voucher"),
          },
        ],
      }),
    ],
  };
  return { sent, verifications, businessPackage };
}
