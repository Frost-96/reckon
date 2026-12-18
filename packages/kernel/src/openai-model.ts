import { canonicalHash } from "@reckon/shared";
import OpenAI, { APIConnectionError, APIError } from "openai";
import type {
  ChatCompletionCreateParamsStreaming,
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "openai/resources/chat/completions";
import type {
  ModelCallOptions,
  ModelClient,
  ModelMessage,
  ModelRequest,
  ModelResponse,
  ModelToolDefinition,
} from "./model.ts";

export const bailianBaseUrl = "https://dashscope.aliyuncs.com/compatible-mode/v1";
export const pinnedModel = "qwen3.7-plus-2026-05-26";
export const apiKeyVariable = "DASHSCOPE_API_KEY";

export interface ModelCallRecorder {
  begin(call: { requestHash: string; request: unknown }): Promise<RecordedModelCall>;
}

export interface RecordedModelCall {
  append(chunk: unknown): Promise<void>;
}

export interface OpenAiModelOptions {
  fetch: typeof globalThis.fetch;
  baseURL: string;
  apiKey: string;
  model: string;
  recorder?: ModelCallRecorder;
}

export class MissingApiKeyError extends Error {
  constructor() {
    super(`A real model run needs ${apiKeyVariable} in the environment`);
    this.name = "MissingApiKeyError";
  }
}

export function requestHashOf(body: unknown): string {
  return canonicalHash(body);
}

export function createOpenAiModel(options: OpenAiModelOptions): ModelClient {
  if (options.apiKey === "") {
    throw new MissingApiKeyError();
  }
  return {
    complete: (request, callOptions = {}) => complete(options, request, callOptions),
  };
}

async function complete(
  options: OpenAiModelOptions,
  request: ModelRequest,
  { signal, onTextDelta, onChunk }: ModelCallOptions,
): Promise<ModelResponse> {
  let sentBody: unknown;
  const client = new OpenAI({
    apiKey: options.apiKey,
    baseURL: options.baseURL,
    maxRetries: 0,
    fetch: (url, init) => {
      if (typeof init?.body !== "string") {
        throw new TypeError("The model request body is not JSON text");
      }
      sentBody = JSON.parse(init.body);
      return options.fetch(url, init);
    },
  });
  const stream = client.chat.completions.stream(chatRequestBody(options.model, request), {
    ...(signal === undefined ? {} : { signal }),
  });
  const chunks = stream[Symbol.asyncIterator]();
  let recorded: RecordedModelCall | undefined;
  for (;;) {
    const next = await asApiError(() => chunks.next(), signal);
    if (next.done === true) {
      break;
    }
    const chunk = next.value;
    onChunk?.();
    if (options.recorder !== undefined && recorded === undefined) {
      recorded = await options.recorder.begin({
        requestHash: requestHashOf(sentBody),
        request: sentBody,
      });
    }
    await recorded?.append(chunk);
    const text = chunk.choices[0]?.delta?.content;
    if (text) {
      await onTextDelta?.(text);
    }
  }
  const completion = await asApiError(() => stream.finalChatCompletion(), signal);
  const choice = completion.choices[0];
  if (choice === undefined) {
    throw new Error(`Model response ${completion.id} has no choice`);
  }
  const { message, finish_reason } = choice;
  const { usage } = completion;
  return {
    content: message.content === "" ? null : message.content,
    toolCalls: (message.tool_calls ?? []).flatMap((call) =>
      call.type === "function"
        ? [{ id: call.id, name: call.function.name, arguments: call.function.arguments }]
        : [],
    ),
    finishReason: finish_reason,
    ...(usage == null
      ? {}
      : { usage: { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens } }),
    model: { requested: options.model, served: completion.model },
    requestHash: requestHashOf(sentBody),
  };
}

async function asApiError<T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof APIError || signal?.aborted) {
      throw error;
    }
    throw new APIConnectionError({
      message: "The model stream broke",
      ...(error instanceof Error ? { cause: error } : {}),
    });
  }
}

type ChatRequestBody = ChatCompletionCreateParamsStreaming & { enable_thinking: boolean };

export function chatRequestBody(model: string, request: ModelRequest): ChatRequestBody {
  const tools = request.tools.map(chatTool);
  return {
    model,
    messages: request.messages.map(chatMessage),
    ...(tools.length === 0 ? {} : { tools, parallel_tool_calls: false }),
    stream: true,
    stream_options: { include_usage: true },
    enable_thinking: false,
    temperature: 1.0,
    max_tokens: 4096,
  };
}

function chatTool(tool: ModelToolDefinition): ChatCompletionTool {
  return {
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  };
}

function chatMessage(message: ModelMessage): ChatCompletionMessageParam {
  switch (message.role) {
    case "system":
    case "user":
      return { role: message.role, content: message.content };
    case "assistant":
      return {
        role: "assistant",
        content: message.content,
        ...(message.toolCalls.length === 0
          ? {}
          : {
              tool_calls: message.toolCalls.map((call) => ({
                id: call.id,
                type: "function" as const,
                function: { name: call.name, arguments: call.arguments },
              })),
            }),
      };
    case "tool":
      return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
  }
}
