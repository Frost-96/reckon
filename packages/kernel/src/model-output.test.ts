import { afterAll, beforeAll, expect, test, vi } from "vitest";
import {
  bailianBaseUrl,
  chatRequestBody,
  createExecutor,
  createOpenAiModel,
  createRun,
  createTask,
  type ExecutionDb,
  getHandoff,
  getRun,
  getTask,
  listUserVisibleMessages,
  type ModelClient,
  type ModelRecording,
  type ModelResponse,
  modelOfRun,
  modelToolDefinitions,
  pinnedModel,
  postCustomerMessage,
  readStepLog,
  replayFetch,
} from "./index.ts";
import { type ExecutionTestDatabase, startExecutionTestDatabase, stockPackage } from "./testing.ts";

let database: ExecutionTestDatabase;
let db: ExecutionDb;

beforeAll(async () => {
  database = await startExecutionTestDatabase();
  db = database.db;
});

afterAll(async () => {
  await database.close();
});

const stock = stockPackage({ "SKU-1": 3 });

async function taskWithMessage(model: { kind: "scripted"; turns: [] } | object = scripted) {
  const run = await createRun(db, { scenario: "stock", config: { model } as never });
  const task = await createTask(db, { customerId: "C1", runId: run.id });
  await postCustomerMessage(db, task.id, "SKU-1 还有货吗？");
  return { runId: run.id, taskId: task.id };
}

const scripted = { kind: "scripted" as const, turns: [] as [] };

function runWith(model: ModelClient | ReturnType<typeof modelOfRun>) {
  return createExecutor({
    db,
    owner: "executor-1",
    businessPackage: stock.businessPackage,
    model,
  }).runOnce();
}

function chunk(delta: Record<string, unknown>, finishReason: string | null = null) {
  return {
    id: "chatcmpl-9",
    object: "chat.completion.chunk",
    created: 1_781_000_000,
    model: pinnedModel,
    choices: [{ index: 0, delta, finish_reason: finishReason, logprobs: null }],
  };
}

const firstRequest = {
  messages: [
    { role: "system" as const, content: stock.businessPackage.systemPrompt },
    { role: "user" as const, content: "SKU-1 还有货吗？" },
  ],
  tools: modelToolDefinitions(stock.businessPackage),
};

function firstCallServing(chunks: Record<string, unknown>[]): ModelRecording {
  return {
    model: pinnedModel,
    calls: [
      {
        request: JSON.parse(JSON.stringify(chatRequestBody(pinnedModel, firstRequest))),
        chunks,
      },
    ],
  };
}

test("an output cut off by the length limit runs none of its tool calls, even with parseable {} arguments, and the task is handed off as truncated with the model step and its finish reason logged", async () => {
  const { taskId } = await taskWithMessage();
  const truncated = firstCallServing([
    chunk({ role: "assistant", content: "我查一下" }),
    chunk({
      tool_calls: [
        {
          index: 0,
          id: "call_9",
          type: "function",
          function: { name: "look_up_stock", arguments: "{}" },
        },
      ],
    }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: "{}" } }] }, "length"),
  ]);
  const model = createOpenAiModel({
    fetch: replayFetch(truncated).fetch,
    baseURL: bailianBaseUrl,
    apiKey: "test-key",
    model: pinnedModel,
  });

  expect(await runWith(model)).toEqual({ taskId, result: "handed_off" });

  expect(stock.lookups).toEqual([]);
  expect(await readStepLog(db, taskId)).toMatchObject([
    {
      seq: 1,
      kind: "model",
      status: "error",
      output: {
        content: "我查一下",
        finishReason: "length",
        toolCalls: [{ id: "call_9", name: "look_up_stock", arguments: "{}{}" }],
      },
    },
  ]);
  expect(await getTask(db, taskId)).toMatchObject({
    state: "HANDED_OFF",
    handoffReason: "MODEL_OUTPUT_TRUNCATED",
  });
  const handoff = await getHandoff(db, taskId);
  expect(handoff?.info).toMatchObject({
    reason: "MODEL_OUTPUT_TRUNCATED",
    modelOutput: { finishReason: "length" },
    lastAgentMessage: null,
  });
  expect(handoff?.summary).toContain("结束原因 length");
  expect(await listUserVisibleMessages(db, taskId)).toMatchObject([{ role: "customer" }]);
});

function answering(response: Partial<ModelResponse>): ModelClient {
  return {
    async complete(_request, options) {
      await options?.onTextDelta?.("库存");
      return { content: "库存充足", toolCalls: [], finishReason: "stop", ...response };
    },
  };
}

const unusableReplies: [string, Partial<ModelResponse>][] = [
  ["content_filter", { finishReason: "content_filter" }],
  ["an unknown finish reason", { finishReason: "insufficient_system_resource" }],
  [
    "a model other than the one requested",
    { model: { requested: pinnedModel, served: "qwen3.7-flash-latest" } },
  ],
];

test.each(unusableReplies)(
  "a reply ended by %s is not sent to the customer: the task is handed off as unusable output",
  async (_what, response) => {
    const { taskId } = await taskWithMessage();

    expect(await runWith(answering(response))).toEqual({ taskId, result: "handed_off" });

    expect(await listUserVisibleMessages(db, taskId)).toMatchObject([{ role: "customer" }]);
    expect(await getTask(db, taskId)).toMatchObject({ handoffReason: "MODEL_OUTPUT_UNUSABLE" });
    expect((await getHandoff(db, taskId))?.info.modelOutput).toEqual({
      finishReason: response.finishReason ?? "stop",
      ...("model" in response ? { model: response.model } : {}),
    });
    expect(await readStepLog(db, taskId)).toMatchObject([
      { kind: "model", status: "error", output: { content: "库存充足" } },
    ]);
  },
);

test("a reply served by the requested model and ended by stop is written as usual", async () => {
  const { taskId } = await taskWithMessage();

  expect(
    await runWith(answering({ model: { requested: pinnedModel, served: pinnedModel } })),
  ).toEqual({ taskId, result: "waiting_user" });

  expect(await listUserVisibleMessages(db, taskId)).toMatchObject([
    { role: "customer" },
    { role: "agent", content: "库存充足" },
  ]);
});

test("a replay run whose request has no recording is voided at that turn and model call, and its task closes without a message, a handoff or a real model call", async () => {
  const lookUp = firstCallServing([
    chunk({ role: "assistant", content: "" }),
    chunk({
      tool_calls: [
        {
          index: 0,
          id: "call_1",
          type: "function",
          function: { name: "look_up_stock", arguments: '{"sku":"SKU-1"}' },
        },
      ],
    }),
    chunk({}, "tool_calls"),
  ]);
  const realFetch = vi.spyOn(globalThis, "fetch");
  const { runId, taskId } = await taskWithMessage({ kind: "replay", recording: lookUp });

  expect(await runWith(modelOfRun(db))).toEqual({ taskId, result: "closed" });

  expect(realFetch).not.toHaveBeenCalled();
  realFetch.mockRestore();
  expect(await getRun(db, runId)).toMatchObject({
    voidedAt: expect.any(Date),
    divergence: { taskId, turn: 1, modelCall: 2, requestHash: expect.any(String) },
  });
  expect(await getTask(db, taskId)).toMatchObject({ state: "CLOSED", handoffReason: null });
  expect(await getHandoff(db, taskId)).toBeUndefined();
  expect(await listUserVisibleMessages(db, taskId)).toMatchObject([{ role: "customer" }]);
  expect(await readStepLog(db, taskId)).toMatchObject([
    { seq: 1, kind: "model" },
    { seq: 2, kind: "tool", input: { name: "look_up_stock" } },
  ]);
});
