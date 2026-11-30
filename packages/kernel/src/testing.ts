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
  type WriteOutcome,
  type WriteRequest,
  type WriteToolDeclaration,
} from "./business-package.ts";
import { connectExecutionDb, type ExecutionDb, migrateExecutionDatabase } from "./db/database.ts";
import type { ModelRequest } from "./model.ts";
import { createTask, postCustomerMessage } from "./tasks.ts";
import { expireLeases } from "./watchdog.ts";

export interface ExecutionTestDatabase {
  db: ExecutionDb;
  pool: pg.Pool;
  close(): Promise<void>;
}

// A freshly migrated execution database of its own, connected as the `execution` role.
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

// Sweeps as the watchdog does until it has found the task's lease run out (by the database
// clock) and put the task back to READY.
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

// A new task of customer C1 whose first message has come in, so its first turn is READY.
export async function taskWithMessage(db: ExecutionDb, content: string): Promise<string> {
  const task = await createTask(db, { customerId: "C1" });
  await postCustomerMessage(db, task.id, content);
  return task.id;
}

// The tool result a model request ends with, as the model is given it.
export function lastToolResult(request: ModelRequest | undefined): unknown {
  const message = request?.messages.at(-1);
  if (message?.role !== "tool") {
    throw new Error("The request does not end with a tool result");
  }
  return JSON.parse(message.content);
}

// A domain-neutral stand-in for a business package with read tools only: stock levels the test
// controls (an item not stocked is a structured error), and list prices, which never change.
// Records every item whose stock is looked up.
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
  // By the business clock (here the wall clock, as the executor's default).
  at: Date;
}

// How the booking service treats the n-th request (from 1) of an operation:
// answer: commits (or replays the earlier commit) and answers;
// lose: commits, but the response never reaches the executor;
// hang: neither commits nor answers, until the executor gives up on it;
// mismatch: refuses it, the operation ID being already taken by a write with other parameters;
// fail: commits, then the call fails in a way that tells the executor nothing (it throws).
export type Delivery = "answer" | "lose" | "hang" | "mismatch" | "fail";

export interface BookingServiceOptions {
  delivery?: (operation: string, n: number) => Delivery;
  // Business rejections by operation name: refused before anything is committed.
  rejections?: Record<string, ToolError>;
  // How many requests of an operation, by name, are turned away (503) before it goes through.
  unavailable?: Record<string, number>;
  // True when the service cannot tell about the n-th verification (from 1) of an operation.
  cannotTell?: (operation: string, n: number) => boolean;
  // Runs as a request arrives, before the service answers it.
  onSend?: (operation: string) => Promise<void>;
  // Runs as a verification arrives, before the service answers it.
  onVerify?: () => Promise<void>;
  // How book_room normalizes its parameters and whether it needs confirming (the defaults
  // unless given).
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

const serviceUnavailable: ToolError = {
  code: "SERVICE_UNAVAILABLE",
  message: "The service is temporarily unavailable; retry later",
};

// A domain-neutral idempotent write service the test controls, behind one write tool: holding a
// room, then issuing a voucher for the hold. The operation ID is the idempotency key. It records
// every request it receives and every verification it is asked for.
export function bookingService({
  delivery = () => "answer",
  rejections = {},
  unavailable = {},
  cannotTell = () => false,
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
    if (how === "hang") {
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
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
    return async ({ operationId }: { operationId: string }): Promise<VerificationOutcome> => {
      verifications.push({ operation, operationId, at: new Date() });
      await onVerify?.();
      const n = verifications.filter((asked) => asked.operation === operation).length;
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
