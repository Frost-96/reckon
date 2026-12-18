import { afterAll, beforeAll, expect, test } from "vitest";
import {
  chatRequestBody,
  createExecutor,
  createRun,
  createTask,
  type ExecutionDb,
  type ExecutorOptions,
  getHandoff,
  listModelRecordings,
  listUserVisibleMessages,
  type ModelRecording,
  modelOfRun,
  modelToolDefinitions,
  pinnedModel,
  postCustomerMessage,
  type RunConfigInput,
  readStepLog,
  replayFetch,
  requestHashOf,
} from "./index.ts";
import {
  type ExecutionTestDatabase,
  startExecutionTestDatabase,
  stockPackage,
  sweepUntilExpired,
} from "./testing.ts";

let database: ExecutionTestDatabase;
let db: ExecutionDb;

beforeAll(async () => {
  database = await startExecutionTestDatabase();
  db = database.db;
});

afterAll(async () => {
  await database.close();
});

const { businessPackage } = stockPackage({ "SKU-1": 3 });

function chunk(delta: Record<string, unknown>, finishReason: string | null = null) {
  return {
    id: "chatcmpl-3",
    object: "chat.completion.chunk",
    created: 1_781_000_000,
    model: pinnedModel,
    choices: [{ index: 0, delta, finish_reason: finishReason, logprobs: null }],
  };
}

const reply = [
  chunk({ role: "assistant", content: "" }),
  chunk({ content: "SKU-1 " }),
  chunk({ content: "还有 3 件。" }),
  chunk({}, "stop"),
  {
    id: "chatcmpl-3",
    object: "chat.completion.chunk",
    created: 1_781_000_000,
    model: pinnedModel,
    choices: [],
    usage: { prompt_tokens: 80, completion_tokens: 6, total_tokens: 86 },
  },
];

const sentBody = JSON.parse(
  JSON.stringify(
    chatRequestBody(pinnedModel, {
      messages: [
        { role: "system", content: businessPackage.systemPrompt },
        { role: "user", content: "SKU-1 还有货吗？" },
      ],
      tools: modelToolDefinitions(businessPackage),
    }),
  ),
);

const provider: ModelRecording = {
  model: pinnedModel,
  calls: [{ request: sentBody, chunks: reply }],
};

async function realModelTask(
  config: Omit<RunConfigInput, "model"> = {},
): Promise<{ runId: string; taskId: string }> {
  const run = await createRun(db, {
    scenario: "stock",
    config: { model: { kind: "real" }, ...config },
  });
  const task = await createTask(db, { customerId: "C1", runId: run.id });
  await postCustomerMessage(db, task.id, "SKU-1 还有货吗？");
  return { runId: run.id, taskId: task.id };
}

function executor(
  options: Partial<ExecutorOptions> = {},
  fetch: typeof globalThis.fetch = replayFetch(provider).fetch,
) {
  return createExecutor({
    db,
    owner: "executor-1",
    businessPackage,
    model: modelOfRun(db, { apiKey: "test-key", fetch }),
    ...options,
  });
}

test("a real model run records every raw chunk of a call under the run, the hash of the body sent and the attempt, and the model step names that hash", async () => {
  const { runId, taskId } = await realModelTask();

  expect(await executor().runOnce()).toEqual({ taskId, result: "waiting_user" });

  expect(await listModelRecordings(db, runId)).toMatchObject([
    {
      runId,
      taskId,
      requestHash: requestHashOf(sentBody),
      attempt: 1,
      request: sentBody,
      chunks: reply,
    },
  ]);
  expect(await readStepLog(db, taskId)).toMatchObject([
    {
      kind: "model",
      attempt: 1,
      output: { requestHash: requestHashOf(sentBody), finishReason: "stop" },
    },
  ]);
});

test("a crash mid-stream keeps what was recorded so far, and the peer's new call is recorded as the next attempt beside it", async () => {
  const { runId, taskId } = await realModelTask();
  const crashed = executor({
    leaseSeconds: 0.5,
    onFaultPoint(point) {
      if (point.name === "mid_model_stream") {
        throw new Error("executor dropped mid-stream");
      }
    },
  });
  await expect(crashed.runOnce()).rejects.toThrow("executor dropped mid-stream");
  await sweepUntilExpired(db, taskId);

  expect(await executor({ owner: "executor-2" }).runOnce()).toEqual({
    taskId,
    result: "waiting_user",
  });

  const hash = requestHashOf(sentBody);
  expect(await listModelRecordings(db, runId)).toMatchObject([
    { requestHash: hash, attempt: 1, chunks: reply.slice(0, 2) },
    { requestHash: hash, attempt: 2, chunks: reply },
  ]);
  expect(await readStepLog(db, taskId)).toMatchObject([
    { kind: "model", attempt: 2, output: { requestHash: hash } },
  ]);
});

function brokenFirst(cutAfter: number): { fetch: typeof globalThis.fetch; sent: number } {
  const encoder = new TextEncoder();
  const replay = replayFetch(provider).fetch;
  const counter = {
    sent: 0,
    fetch: async (input: string | URL | Request, init?: RequestInit) => {
      counter.sent += 1;
      if (counter.sent > 1) {
        return replay(input, init);
      }
      const pending = reply.slice(0, cutAfter);
      return new Response(
        new ReadableStream({
          pull(controller) {
            const next = pending.shift();
            if (next === undefined) {
              controller.error(new TypeError("terminated"));
              return;
            }
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(next)}\n\n`));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  };
  return counter;
}

test("a stream that breaks midway is retried in the same attempt, and the call keeps one recording: the chunks of the try that succeeded", async () => {
  const { runId, taskId } = await realModelTask({ modelRetryPolicy: { initialBackoffMs: 10 } });
  const provider = brokenFirst(2);

  expect(await executor({}, provider.fetch).runOnce()).toEqual({
    taskId,
    result: "waiting_user",
  });

  expect(provider.sent).toBe(2);
  expect(await listModelRecordings(db, runId)).toEqual([
    expect.objectContaining({ requestHash: requestHashOf(sentBody), attempt: 1, chunks: reply }),
  ]);
  expect(await listUserVisibleMessages(db, taskId)).toMatchObject([
    { role: "customer" },
    { role: "agent", content: "SKU-1 还有 3 件。" },
  ]);
});

test("a quota error from the real client hands the task off after one request, with its status and code but none of the request's headers or key", async () => {
  const { taskId } = await realModelTask();
  let sent = 0;
  const quotaExhausted: typeof globalThis.fetch = async () => {
    sent += 1;
    return Response.json(
      {
        error: {
          code: "insufficient_quota",
          type: "insufficient_quota",
          message: "You exceeded your current quota",
        },
      },
      { status: 429, headers: { "x-request-id": "req-1" } },
    );
  };

  expect(await executor({}, quotaExhausted).runOnce()).toEqual({ taskId, result: "handed_off" });

  expect(sent).toBe(1);
  const handoff = await getHandoff(db, taskId);
  expect(handoff?.info).toMatchObject({
    reason: "MODEL_REQUEST_REJECTED",
    modelApiError: { status: 429, code: "insufficient_quota", attempts: 1 },
  });
  const written = JSON.stringify(handoff);
  for (const secret of ["test-key", "Bearer", "authorization", "req-1"]) {
    expect(written).not.toContain(secret);
  }
});
