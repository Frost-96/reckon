import { setTimeout as sleep } from "node:timers/promises";
import { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError } from "openai";
import {
  type ModelApiErrorFacts,
  modelRequestRejected,
  modelServiceUnavailable,
} from "./handoff.ts";
import type { ModelClient, ModelRequest, ModelResponse } from "./model.ts";
import type { ModelRetryPolicy } from "./retry.ts";

export interface ModelApiErrorClass {
  kind: "transient" | "persistent";
  status?: number;
  code?: string;
}

const throttlingCodes: ReadonlySet<string> = new Set([
  "Throttling.RateQuota",
  "Throttling.BurstRate",
  "Throttling.Concurrency",
  "Throttling",
  "limit_requests",
]);

const tooManyRequests = 429;

export function classifyModelApiError(error: unknown): ModelApiErrorClass | undefined {
  if (!(error instanceof APIError) || error instanceof APIUserAbortError) {
    return undefined;
  }
  if (error instanceof APIConnectionError) {
    return { kind: "transient" };
  }
  const { status } = error;
  const code = errorCodeOf(error);
  const facts = {
    ...(status === undefined ? {} : { status }),
    ...(code === undefined ? {} : { code }),
  };
  const transient =
    (status !== undefined && status >= 500) ||
    (status === tooManyRequests && code !== undefined && throttlingCodes.has(code));
  return { kind: transient ? "transient" : "persistent", ...facts };
}

function errorCodeOf(error: APIError): string | undefined {
  const code = error.code ?? error.type;
  return typeof code === "string" && code !== "" ? code : undefined;
}

export interface ModelCallContext {
  model: ModelClient;
  modelRetryPolicy: ModelRetryPolicy;
  signal: AbortSignal;
}

export type ModelCallResult =
  | { ok: true; response: ModelResponse }
  | { ok: false; reason: string; modelApiError: ModelApiErrorFacts };

export type TextDeltaOfTry = (retry: number) => (text: string) => Promise<void>;

export async function callModel(
  context: ModelCallContext,
  request: ModelRequest,
  textDeltaOfTry: TextDeltaOfTry,
): Promise<ModelCallResult> {
  const { modelRetryPolicy: policy, signal } = context;
  for (let attempts = 1; ; attempts += 1) {
    try {
      const response = await tryOnce(context, request, textDeltaOfTry(attempts - 1));
      return { ok: true, response };
    } catch (error) {
      const failure = signal.aborted ? undefined : classifyModelApiError(error);
      if (failure === undefined) {
        throw error;
      }
      const { kind, ...facts } = failure;
      const modelApiError = { ...facts, attempts };
      if (kind === "persistent") {
        return { ok: false, reason: modelRequestRejected, modelApiError };
      }
      if (attempts >= policy.maxAttempts) {
        return { ok: false, reason: modelServiceUnavailable, modelApiError };
      }
      await sleepUnlessAborted(backoffMs(policy, attempts, error), signal);
    }
  }
}

async function tryOnce(
  { model, modelRetryPolicy, signal }: ModelCallContext,
  request: ModelRequest,
  onTextDelta: (text: string) => Promise<void>,
): Promise<ModelResponse> {
  const gapMs = modelRetryPolicy.chunkGapTimeoutMs;
  const stalled = new APIConnectionTimeoutError({ message: `No chunk arrived for ${gapMs}ms` });
  const stall = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const onChunk = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stall.abort(stalled), gapMs);
  };
  onChunk();
  try {
    return await model.complete(request, {
      signal: AbortSignal.any([signal, stall.signal]),
      onTextDelta,
      onChunk,
    });
  } catch (error) {
    throw stall.signal.aborted && !signal.aborted ? stalled : error;
  } finally {
    clearTimeout(timer);
  }
}

function backoffMs(policy: ModelRetryPolicy, failedAttempt: number, error: unknown): number {
  const backoff = policy.initialBackoffMs * policy.backoffMultiplier ** (failedAttempt - 1);
  const retryAfter = retryAfterMs(error);
  return retryAfter === undefined ? backoff : Math.min(retryAfter, backoff);
}

function retryAfterMs(error: unknown): number | undefined {
  if (!(error instanceof APIError) || error.status !== tooManyRequests) {
    return undefined;
  }
  const header = error.headers?.get("retry-after");
  if (header == null || header.trim() === "") {
    return undefined;
  }
  const seconds = Number(header);
  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000);
  }
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

async function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await sleep(ms, undefined, { signal });
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  }
}
