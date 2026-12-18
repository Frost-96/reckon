import { canonicalJson } from "@reckon/shared";
import type {
  ModelCallOptions,
  ModelClient,
  ModelRequest,
  ModelResponse,
  ModelToolCall,
  ModelUsage,
} from "./model.ts";

export interface ScriptedToolCall {
  id?: string | undefined;
  name: string;
  arguments: unknown;
}

export interface ScriptedResponse {
  content?: string | undefined;
  toolCalls?: ScriptedToolCall[] | undefined;
}

export type ScriptedStep =
  | ScriptedResponse
  | ((
      request: ModelRequest,
      options: ModelCallOptions,
    ) => Promise<ScriptedResponse> | ScriptedResponse);

export interface ScriptedModel extends ModelClient {
  readonly requests: readonly ModelRequest[];
}

export function createScriptedModel(script: readonly ScriptedStep[]): ScriptedModel {
  const requests: ModelRequest[] = [];
  return {
    requests,
    async complete(request, options = {}) {
      const index = requests.length;
      requests.push(structuredClone(request));
      const step = script[index];
      if (step === undefined) {
        throw new Error(`Scripted model has no response for request #${index + 1}`);
      }
      const scripted = typeof step === "function" ? await step(request, options) : step;
      return stream(request, scripted, `call_${index + 1}`, options);
    },
  };
}

export function createTurnScriptedModel(
  turns: readonly (readonly ScriptedResponse[])[],
): ModelClient {
  return {
    async complete(request, options = {}) {
      const turn = request.messages.filter((message) => message.role === "user").length;
      const lastUser = request.messages.findLastIndex((message) => message.role === "user");
      const call =
        request.messages.slice(lastUser + 1).filter((message) => message.role === "assistant")
          .length + 1;
      const scripted = turns[turn - 1]?.[call - 1];
      if (scripted === undefined) {
        throw new Error(`Scripted model has no response for call ${call} of turn ${turn}`);
      }
      return stream(request, scripted, `call_${turn}_${call}`, options);
    },
  };
}

async function stream(
  request: ModelRequest,
  scripted: ScriptedResponse,
  callIdPrefix: string,
  options: ModelCallOptions,
): Promise<ModelResponse> {
  for (const fragment of fragments(scripted.content ?? "")) {
    options.signal?.throwIfAborted();
    options.onChunk?.();
    await options.onTextDelta?.(fragment);
  }
  options.signal?.throwIfAborted();
  const { content, toolCalls } = toResponse(scripted, callIdPrefix);
  return {
    content,
    toolCalls,
    finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
    usage: estimatedUsage(request, { content, toolCalls }),
  };
}

const charactersPerToken = 4;

function estimatedUsage(
  request: ModelRequest,
  response: Pick<ModelResponse, "content" | "toolCalls">,
): ModelUsage {
  const tokens = (json: string) => Math.ceil(Array.from(json).length / charactersPerToken);
  return {
    inputTokens: tokens(canonicalJson(request)),
    outputTokens: tokens(canonicalJson(response)),
  };
}

const fragmentLength = 4;

function fragments(text: string): string[] {
  const codePoints = Array.from(text);
  const result: string[] = [];
  for (let start = 0; start < codePoints.length; start += fragmentLength) {
    result.push(codePoints.slice(start, start + fragmentLength).join(""));
  }
  return result;
}

function toResponse(
  scripted: ScriptedResponse,
  callIdPrefix: string,
): Pick<ModelResponse, "content" | "toolCalls"> {
  const toolCalls = (scripted.toolCalls ?? []).map(
    (call, k): ModelToolCall => ({
      id: call.id ?? `${callIdPrefix}_${k + 1}`,
      name: call.name,
      arguments:
        typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments),
    }),
  );
  return { content: scripted.content ?? null, toolCalls };
}
