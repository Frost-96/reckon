import { readFileSync } from "node:fs";
import { join } from "node:path";
import { APIConnectionError, APIError } from "openai";
import { expect, test } from "vitest";
import type { ModelRequest } from "./model.ts";
import {
  bailianBaseUrl,
  chatRequestBody,
  createOpenAiModel,
  MissingApiKeyError,
  pinnedModel,
  requestHashOf,
} from "./openai-model.ts";
import { type ModelRecording, replayFetch } from "./replay.ts";

const request: ModelRequest = {
  messages: [
    { role: "system", content: "你是售后客服。" },
    { role: "user", content: "我想退货" },
  ],
  tools: [
    {
      name: "query_order",
      description: "查询订单",
      parameters: { type: "object", properties: { orderId: { type: "string" } } },
    },
  ],
};

function chunk(delta: Record<string, unknown>, finishReason: string | null = null) {
  return {
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1_781_000_000,
    model: pinnedModel,
    choices: [{ index: 0, delta, finish_reason: finishReason, logprobs: null }],
  };
}

const usageChunk = {
  id: "chatcmpl-1",
  object: "chat.completion.chunk",
  created: 1_781_000_000,
  model: pinnedModel,
  choices: [],
  usage: { prompt_tokens: 120, completion_tokens: 9, total_tokens: 129 },
};

function sentBody(modelRequest: ModelRequest, model = pinnedModel) {
  return JSON.parse(JSON.stringify(chatRequestBody(model, modelRequest)));
}

function recordingOf(chunks: Record<string, unknown>[]): ModelRecording {
  return { model: pinnedModel, calls: [{ request: sentBody(request), chunks }] };
}

function modelServing(chunks: Record<string, unknown>[], sent: unknown[] = []) {
  const { fetch } = replayFetch(recordingOf(chunks));
  return createOpenAiModel({
    fetch: (input, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return fetch(input, init);
    },
    baseURL: bailianBaseUrl,
    apiKey: "test-key",
    model: pinnedModel,
  });
}

test("text arrives through onTextDelta chunk by chunk and the response carries the finish reason, usage, the echoed model and the hash of the body sent", async () => {
  const model = modelServing([
    chunk({ role: "assistant", content: "" }),
    chunk({ content: "您好，" }),
    chunk({ content: "请问是哪一笔订单？" }),
    chunk({}, "stop"),
    usageChunk,
  ]);
  const fragments: string[] = [];

  const response = await model.complete(request, {
    onTextDelta: (text) => {
      fragments.push(text);
    },
  });

  expect(fragments).toEqual(["您好，", "请问是哪一笔订单？"]);
  expect(response).toEqual({
    content: "您好，请问是哪一笔订单？",
    toolCalls: [],
    finishReason: "stop",
    usage: { inputTokens: 120, outputTokens: 9 },
    model: { requested: pinnedModel, served: pinnedModel },
    requestHash: requestHashOf(sentBody(request)),
  });
});

test("the request carries the pinned call parameters: no thinking, temperature 1, no parallel tool calls, at most 4096 output tokens, usage in the last chunk, and no top_p or seed", async () => {
  const sent: unknown[] = [];
  const model = modelServing(
    [chunk({ role: "assistant", content: "好" }, "stop"), usageChunk],
    sent,
  );

  await model.complete(request);

  expect(sent).toEqual([
    {
      model: pinnedModel,
      messages: [
        { role: "system", content: "你是售后客服。" },
        { role: "user", content: "我想退货" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "query_order",
            description: "查询订单",
            parameters: { type: "object", properties: { orderId: { type: "string" } } },
          },
        },
      ],
      parallel_tool_calls: false,
      stream: true,
      stream_options: { include_usage: true },
      enable_thinking: false,
      temperature: 1,
      max_tokens: 4096,
    },
  ]);
});

test("an assistant turn with tool calls and the tool results go back in the chat format", () => {
  const body = chatRequestBody(pinnedModel, {
    messages: [
      { role: "user", content: "查订单" },
      {
        role: "assistant",
        content: null,
        toolCalls: [{ id: "call_1", name: "query_order", arguments: '{"orderId":"O1"}' }],
      },
      { role: "tool", toolCallId: "call_1", content: '{"id":"O1"}' },
      { role: "assistant", content: "查到了", toolCalls: [] },
    ],
    tools: [],
  });

  expect(body.messages).toEqual([
    { role: "user", content: "查订单" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "query_order", arguments: '{"orderId":"O1"}' },
        },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: '{"id":"O1"}' },
    { role: "assistant", content: "查到了" },
  ]);
  expect(body).not.toHaveProperty("tools");
  expect(body).not.toHaveProperty("parallel_tool_calls");
});

test("a real model run cannot be built without an API key", () => {
  expect(() =>
    createOpenAiModel({ fetch, baseURL: bailianBaseUrl, apiKey: "", model: pinnedModel }),
  ).toThrow(MissingApiKeyError);
});

test("every raw chunk is handed to the recorder, in order, under the hash of the body actually sent", async () => {
  const chunks = [
    chunk({ role: "assistant", content: "" }),
    chunk({ content: "好的" }),
    chunk({}, "stop"),
    usageChunk,
  ];
  const { fetch } = replayFetch(recordingOf(chunks));
  const begun: { requestHash: string; request: unknown }[] = [];
  const appended: unknown[] = [];
  const textSeenWithChunks: number[] = [];
  const model = createOpenAiModel({
    fetch,
    baseURL: bailianBaseUrl,
    apiKey: "test-key",
    model: pinnedModel,
    recorder: {
      async begin(call) {
        begun.push(call);
        return {
          async append(raw) {
            appended.push(raw);
          },
        };
      },
    },
  });

  await model.complete(request, {
    onTextDelta: () => {
      textSeenWithChunks.push(appended.length);
    },
  });

  expect(begun).toEqual([
    { requestHash: requestHashOf(sentBody(request)), request: sentBody(request) },
  ]);
  expect(appended).toEqual(chunks);
  expect(textSeenWithChunks).toEqual([2]);
});

test("an aborted call rejects", async () => {
  const model = modelServing([chunk({ role: "assistant", content: "好" }, "stop"), usageChunk]);

  await expect(model.complete(request, { signal: AbortSignal.abort() })).rejects.toThrow();
});

const parallelChunks: Record<string, unknown>[] = JSON.parse(
  readFileSync(join(import.meta.dirname, "fixtures/parallel-tool-call-chunks.json"), "utf8"),
);

const bothOrders = [
  { id: "call_08fea5eff3784a8d8a8aa4c1", name: "query_order", arguments: '{"orderId": "O-1001"}' },
  { id: "call_a484057260d846dab6f64cda", name: "query_order", arguments: '{"orderId": "O-1002"}' },
];

test("several tool calls returned one after another, as recorded from a real call with parallel tool calls on, are stitched each from its own fragments", async () => {
  const response = await modelServing(parallelChunks).complete(request);

  expect(response).toMatchObject({
    content: null,
    toolCalls: bothOrders,
    finishReason: "tool_calls",
    usage: { inputTokens: 323, outputTokens: 61 },
  });
});

function toolCallIndexOf(chunk: Record<string, unknown>): number | undefined {
  const [choice] = chunk.choices as { delta: { tool_calls?: { index: number }[] } }[];
  return choice?.delta.tool_calls?.[0]?.index;
}

test("tool calls whose fragments interleave are stitched by their index", async () => {
  const first = parallelChunks.filter((chunk) => toolCallIndexOf(chunk) === 0);
  const second = parallelChunks.filter((chunk) => toolCallIndexOf(chunk) === 1);
  const rest = parallelChunks.filter((chunk) => toolCallIndexOf(chunk) === undefined);
  const interleaved = first.flatMap((chunk, k) => [
    chunk,
    ...(second[k] === undefined ? [] : [second[k]]),
  ]);
  expect(interleaved.map(toolCallIndexOf)).toEqual([0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 0]);

  const response = await modelServing([...interleaved, ...rest]).complete(request);

  expect(response.toolCalls).toEqual(bothOrders);
});

const singleCallChunks: Record<string, unknown>[] = JSON.parse(
  readFileSync(join(import.meta.dirname, "fixtures/single-tool-call-chunks.json"), "utf8"),
);

test("one tool call whose name opens the stream and whose arguments come in dozens of fragments, as recorded from a real call, is stitched whole", async () => {
  expect(singleCallChunks.length).toBeGreaterThan(20);

  const response = await modelServing(singleCallChunks).complete(request);

  expect(response).toMatchObject({
    content: null,
    finishReason: "tool_calls",
    usage: { inputTokens: 1795, outputTokens: 138 },
  });
  expect(response.toolCalls).toHaveLength(1);
  const [call] = response.toolCalls;
  expect(call).toMatchObject({ id: "call_73210b36da19403eb88c12d7", name: "request_confirmation" });
  expect(JSON.parse(call?.arguments ?? "")).toEqual({
    tool: "submit_return",
    parameters: {
      orderId: "O-49182",
      lineId: "L1",
      quantity: 1,
      reason: "不想要了",
      returnFeeCents: 0,
    },
    message:
      "请确认退货信息：订单号 O-49182，商品行 L1（陶瓷碗），数量 1，原因“不想要了”，退货运费 0 元。确认后我将为您提交退货申请。",
  });
});

function failingWith(status: number, body: unknown, calls: { n: number }) {
  return createOpenAiModel({
    fetch: async () => {
      calls.n += 1;
      return Response.json(body, { status });
    },
    baseURL: bailianBaseUrl,
    apiKey: "test-key",
    model: pinnedModel,
  });
}

test.each([
  [503, { error: { code: "ServiceUnavailable", message: "busy" } }],
  [429, { error: { code: "limit_requests", message: "slow down" } }],
  [500, { error: { code: "InternalError", message: "oops" } }],
])(
  "a request answered with HTTP %i is sent once: the client leaves retrying to the kernel",
  async (status, body) => {
    const calls = { n: 0 };

    const failed = failingWith(status, body, calls).complete(request);

    await expect(failed).rejects.toBeInstanceOf(APIError);
    await expect(failed).rejects.toMatchObject({ status });
    expect(calls.n).toBe(1);
  },
);

test("a connection that cannot be opened rejects with a connection error after one try", async () => {
  let calls = 0;
  const model = createOpenAiModel({
    fetch: async () => {
      calls += 1;
      throw new TypeError("fetch failed");
    },
    baseURL: bailianBaseUrl,
    apiKey: "test-key",
    model: pinnedModel,
  });

  await expect(model.complete(request)).rejects.toBeInstanceOf(APIConnectionError);
  expect(calls).toBe(1);
});

function breakingAfter(chunks: Record<string, unknown>[]): typeof globalThis.fetch {
  const encoder = new TextEncoder();
  const pending = [...chunks];
  return async () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          const sent = pending.shift();
          if (sent === undefined) {
            controller.error(new TypeError("terminated"));
            return;
          }
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(sent)}\n\n`));
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
}

test("a stream that breaks after some chunks rejects with a connection error, after handing over the chunks it got", async () => {
  const fragments: string[] = [];
  const model = createOpenAiModel({
    fetch: breakingAfter([
      chunk({ role: "assistant", content: "您好，" }),
      chunk({ content: "请" }),
    ]),
    baseURL: bailianBaseUrl,
    apiKey: "test-key",
    model: pinnedModel,
  });

  const failed = model.complete(request, {
    onTextDelta: (text) => {
      fragments.push(text);
    },
  });

  await expect(failed).rejects.toBeInstanceOf(APIConnectionError);
  expect(fragments).toEqual(["您好，", "请"]);
});

test("an error thrown by the caller's own text handler escapes as it is", async () => {
  const model = modelServing([chunk({ role: "assistant", content: "好" }, "stop"), usageChunk]);
  const dropped = new Error("executor dropped mid-stream");

  await expect(
    model.complete(request, {
      onTextDelta: () => {
        throw dropped;
      },
    }),
  ).rejects.toBe(dropped);
});

test("every raw chunk is reported to onChunk as it arrives", async () => {
  const chunks = [chunk({ role: "assistant", content: "" }), chunk({}, "stop"), usageChunk];
  let reported = 0;

  await modelServing(chunks).complete(request, {
    onChunk: () => {
      reported += 1;
    },
  });

  expect(reported).toBe(chunks.length);
});

test("a chunk the client cannot parse escapes as it is, not as a broken connection", async () => {
  const model = createOpenAiModel({
    fetch: async () =>
      new Response(
        `data: ${JSON.stringify(chunk({ role: "assistant", content: "好" }))}\n\ndata: {not json\n\n`,
        {
          headers: { "content-type": "text/event-stream" },
        },
      ),
    baseURL: bailianBaseUrl,
    apiKey: "test-key",
    model: pinnedModel,
  });

  const failed = model.complete(request);

  await expect(failed).rejects.toThrow("malformed server-sent event JSON");
  await expect(failed).rejects.not.toBeInstanceOf(APIError);
});
