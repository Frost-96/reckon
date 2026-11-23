import { afterAll, beforeAll, expect, onTestFinished, test } from "vitest";
import { z } from "zod";
import {
  type BusinessPackage,
  createExecutor,
  createScriptedModel,
  createTask,
  createWatchdog,
  defineWriteTool,
  type ExecutionDb,
  type ExecutorOptions,
  listLeaseEvents,
  listUserVisibleMessages,
  listWriteIntents,
  type ModelRequest,
  postCustomerMessage,
  type ScriptedStep,
  type WriteOutcome,
  type WriteRequest,
} from "./index.ts";
import { type ExecutionTestDatabase, startExecutionTestDatabase } from "./testing.ts";

let database: ExecutionTestDatabase;
let db: ExecutionDb;

beforeAll(async () => {
  database = await startExecutionTestDatabase();
  db = database.db;
});

afterAll(async () => {
  await database.close();
});

interface SentWrite {
  operation: string;
  operationId: string;
  parameters: unknown;
  deadline: Date;
}

interface Verification {
  operation: string;
  operationId: string;
  // By the business clock (here the wall clock, as the executor's default).
  at: Date;
}

// How the service treats the n-th request (from 1) of an operation:
// answer: commits (or replays the earlier commit) and answers;
// lose: commits, but the response never reaches the executor.
type Delivery = "answer" | "lose";

interface BookingServiceOptions {
  delivery?: (operation: string, n: number) => Delivery;
}

// A domain-neutral idempotent write service the test controls: holding a room, then issuing a
// voucher for the hold. The operation ID is the idempotency key. It records every request it
// receives and every verification it is asked for.
function bookingService({ delivery = () => "answer" }: BookingServiceOptions = {}) {
  const sent: SentWrite[] = [];
  const verifications: Verification[] = [];
  const committed = new Map<string, { parameters: unknown; result: unknown }>();

  async function receive(
    operation: string,
    request: WriteRequest,
    result: () => unknown,
  ): Promise<WriteOutcome> {
    const { operationId, parameters, deadline } = request;
    sent.push({ operation, operationId, parameters, deadline });
    const n = sent.filter((write) => write.operation === operation).length;
    const earlier = committed.get(operationId);
    if (earlier === undefined) {
      committed.set(operationId, { parameters, result: result() });
    }
    const commit = committed.get(operationId);
    if (delivery(operation, n) === "lose") {
      return { status: "unknown" };
    }
    return { status: "done", result: commit?.result };
  }

  function verify(operation: string) {
    return async ({ operationId }: { operationId: string }) => {
      verifications.push({ operation, operationId, at: new Date() });
      const commit = committed.get(operationId);
      return commit === undefined
        ? { status: "absent" as const }
        : { status: "done" as const, result: commit.result };
    };
  }

  const businessPackage: BusinessPackage = {
    systemPrompt: "You book rooms.",
    tools: [
      defineWriteTool({
        kind: "write",
        name: "book_room",
        description: "Hold a room and issue its voucher",
        parameters: z.object({ roomId: z.string(), nights: z.int().positive() }),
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

const booking = { roomId: "R7", nights: 2 };
const book = { toolCalls: [{ name: "book_room", arguments: booking }] };

// Short enough that a stopped heartbeat loses the lease while the executor waits to verify.
const shortLease = { leaseSeconds: 0.5, heartbeatIntervalMs: 100 };

async function runTurnWith(
  businessPackage: BusinessPackage,
  script: ScriptedStep[],
  options: Partial<ExecutorOptions> = {},
) {
  const model = createScriptedModel(script);
  const executor = createExecutor({ db, owner: "executor-1", businessPackage, model, ...options });
  const outcome = await executor.runOnce();
  return { model, outcome };
}

function lastToolResult(request: ModelRequest | undefined): unknown {
  const message = request?.messages.at(-1);
  if (message?.role !== "tool") {
    throw new Error("The request does not end with a tool result");
  }
  return JSON.parse(message.content);
}

// Turn 1 asks to confirm the booking; the customer confirms it, which starts turn 2.
async function confirmedTask(businessPackage: BusinessPackage): Promise<string> {
  const task = await createTask(db, { customerId: "C1" });
  await postCustomerMessage(db, task.id, "book R7 for two nights");
  await runTurnWith(businessPackage, [
    {
      toolCalls: [
        {
          name: "request_confirmation",
          arguments: { tool: "book_room", parameters: booking, message: "Book R7?" },
        },
      ],
    },
  ]);
  const request = (await listUserVisibleMessages(db, task.id)).at(-1);
  if (request?.payload?.kind !== "confirmation_request") {
    throw new Error("No confirmation was requested");
  }
  await postCustomerMessage(db, task.id, "yes", { confirms: request.seq });
  return task.id;
}

test("a write whose response was lost is verified only after its deadline and the margin, holding the lease meanwhile, and its result is reused", async () => {
  const service = bookingService({
    delivery: (operation, n) => (operation === "hold_room" && n === 1 ? "lose" : "answer"),
  });
  const taskId = await confirmedTask(service.businessPackage);
  // Sweeps as the API's watchdog does, so a heartbeat that stopped while waiting would lose the lease.
  const watchdog = createWatchdog({ db, scanIntervalMs: 20 });
  watchdog.start();
  onTestFinished(() => watchdog.stop());

  const { model, outcome } = await runTurnWith(
    service.businessPackage,
    [book, { content: "Booked." }],
    { ...shortLease, writeDeadlineMs: 600, verificationMarginMs: 300 },
  );

  expect(outcome).toEqual({ taskId, result: "waiting_user" });
  const [hold, voucher] = service.sent;
  expect(service.sent.map((write) => write.operation)).toEqual(["hold_room", "issue_voucher"]);
  expect(service.verifications).toEqual([
    { operation: "hold_room", operationId: hold?.operationId, at: expect.any(Date) },
  ]);
  const verifiedAt = service.verifications[0]?.at.getTime() ?? 0;
  expect(verifiedAt).toBeGreaterThanOrEqual((hold?.deadline.getTime() ?? Infinity) + 300);
  expect((await listLeaseEvents(db, taskId)).map((event) => event.kind)).not.toContain("expired");
  const holdId = `H-${hold?.operationId.slice(0, 8)}`;
  expect(await listWriteIntents(db, taskId)).toMatchObject([
    { operation: "hold_room", state: "VERIFIED_DONE", result: { holdId } },
    { operation: "issue_voucher", state: "CONFIRMED" },
  ]);
  expect(voucher?.parameters).toEqual({ holdId });
  expect(lastToolResult(model.requests[1])).toEqual({
    hold_room: { holdId },
    issue_voucher: { voucherId: `V-${voucher?.operationId.slice(0, 8)}` },
  });
});
