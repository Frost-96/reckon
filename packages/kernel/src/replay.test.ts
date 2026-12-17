import { ChatCompletionStream } from "openai/lib/ChatCompletionStream";
import { Stream } from "openai/streaming";
import { afterEach, expect, test, vi } from "vitest";
import type { ModelRequest } from "./model.ts";
import { bailianBaseUrl, chatRequestBody, createOpenAiModel, pinnedModel } from "./openai-model.ts";
import {
  createReplayModel,
  type ModelRecording,
  ReplayDivergenceError,
  replayFetch,
} from "./replay.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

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

const chunks = [
  chunk({ role: "assistant", content: "" }),
  chunk({ content: "您好，" }),
  chunk({ content: "请问" }),
  chunk({ content: "是哪一笔订单？" }),
  chunk({}, "stop"),
  {
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1_781_000_000,
    model: pinnedModel,
    choices: [],
    usage: { prompt_tokens: 120, completion_tokens: 9, total_tokens: 129 },
  },
];

function recordedBody(modelRequest: ModelRequest): Record<string, unknown> {
  return JSON.parse(JSON.stringify(chatRequestBody(pinnedModel, modelRequest)));
}

const recording: ModelRecording = {
  model: pinnedModel,
  calls: [{ request: recordedBody(request), chunks }],
};

test("a recorded request is answered chunk by chunk through the SDK's SSE parsing and its stream helper, and no request leaves for a real model", async () => {
  const realFetch = vi.spyOn(globalThis, "fetch");
  const parseSse = vi.spyOn(Stream, "fromSSEResponse");
  const streamHelper = vi.spyOn(ChatCompletionStream, "createChatCompletion");
  const fragments: string[] = [];

  const response = await createReplayModel(recording).complete(request, {
    onTextDelta: (text) => {
      fragments.push(text);
    },
  });

  expect(fragments).toEqual(["您好，", "请问", "是哪一笔订单？"]);
  expect(response).toMatchObject({
    content: "您好，请问是哪一笔订单？",
    finishReason: "stop",
    usage: { inputTokens: 120, outputTokens: 9 },
    model: { requested: pinnedModel, served: pinnedModel },
  });
  expect(parseSse).toHaveBeenCalledOnce();
  expect(streamHelper).toHaveBeenCalledOnce();
  expect(realFetch).not.toHaveBeenCalled();
});

test("the replayed request is the SDK's own: posted to chat completions with the SDK's headers", async () => {
  const { fetch } = replayFetch(recording);
  const seen: { url: string; headers: Headers }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    seen.push({ url: String(input), headers: new Headers(init?.headers) });
    return fetch(input, init);
  });

  await createOpenAiModel({
    fetch: globalThis.fetch,
    baseURL: bailianBaseUrl,
    apiKey: "replay",
    model: pinnedModel,
  }).complete(request);

  expect(seen).toHaveLength(1);
  expect(seen[0]?.url).toBe(`${bailianBaseUrl}/chat/completions`);
  expect(seen[0]?.headers.get("user-agent")).toMatch(/^OpenAI\/JS /);
  expect(seen[0]?.headers.get("x-stainless-helper-method")).toBe("stream");
});

const changedRequests: [string, ModelRecording, ModelRequest][] = [
  [
    "a message",
    recording,
    { ...request, messages: [...request.messages.slice(0, 1), { role: "user", content: "退货" }] },
  ],
  [
    "a tool definition",
    recording,
    { ...request, tools: [{ ...request.tools[0], description: "查订单" } as never] },
  ],
  ["the model identifier", { ...recording, model: "qwen3.7-flash-2026-09-01" }, request],
  [
    "a call parameter",
    { ...recording, calls: [{ request: { ...recordedBody(request), temperature: 0.7 }, chunks }] },
    request,
  ],
];

test.each(changedRequests)(
  "a request whose %s differs from the recording diverges at once, without retrying and without reaching a real model",
  async (_what, usedRecording, usedRequest) => {
    const realFetch = vi.spyOn(globalThis, "fetch");
    const replay = createReplayModel(usedRecording);

    const call = replay.complete(usedRequest);

    await expect(call).rejects.toBeInstanceOf(ReplayDivergenceError);
    expect(realFetch).not.toHaveBeenCalled();
  },
);

test("a divergence is reported once per request: the SDK does not retry it", async () => {
  const replay = replayFetch(recording);
  const model = createOpenAiModel({
    fetch: replay.fetch,
    baseURL: bailianBaseUrl,
    apiKey: "replay",
    model: "another-model",
  });

  await expect(model.complete(request)).rejects.toThrow();

  expect(replay.misses).toHaveLength(1);
});

test("a recording holding the same request twice is refused", () => {
  expect(() =>
    replayFetch({ ...recording, calls: [...recording.calls, ...recording.calls] }),
  ).toThrow(/more than once/);
});
