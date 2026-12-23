export interface ModelToolCall {
  id: string;
  name: string;
  arguments: string;
}

export type ModelMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; toolCalls: ModelToolCall[] }
  | { role: "tool"; toolCallId: string; content: string };

export interface ModelToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ModelRequest {
  messages: ModelMessage[];
  tools: ModelToolDefinition[];
}

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface ModelIdentity {
  requested: string;
  served: string;
}

export interface ModelResponse {
  content: string | null;
  toolCalls: ModelToolCall[];
  finishReason: string;
  usage?: ModelUsage;
  model?: ModelIdentity;
  requestHash?: string;
}

export interface ModelCallOptions {
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void | Promise<void>;
  onChunk?: () => void;
}

export interface ModelClient {
  complete(request: ModelRequest, options?: ModelCallOptions): Promise<ModelResponse>;
}
