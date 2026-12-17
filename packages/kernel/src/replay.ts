import { z } from "zod";
import type { ModelClient } from "./model.ts";
import { bailianBaseUrl, createOpenAiModel, requestHashOf } from "./openai-model.ts";

export const recordedCallSchema = z
  .object({
    request: z.record(z.string(), z.unknown()),
    chunks: z.array(z.record(z.string(), z.unknown())).min(1),
  })
  .strict();

export const modelRecordingSchema = z
  .object({
    model: z.string().min(1),
    calls: z.array(recordedCallSchema),
  })
  .strict();

export type RecordedCall = z.output<typeof recordedCallSchema>;
export type ModelRecording = z.output<typeof modelRecordingSchema>;

export class ReplayDivergenceError extends Error {
  readonly requestHash: string;

  constructor(requestHash: string, options?: ErrorOptions) {
    super(`The recording has no model response for request ${requestHash}`, options);
    this.name = "ReplayDivergenceError";
    this.requestHash = requestHash;
  }
}

export interface ReplayFetch {
  fetch: typeof globalThis.fetch;
  misses: string[];
}

export function replayFetch(recording: ModelRecording): ReplayFetch {
  const byHash = new Map<string, RecordedCall>();
  for (const call of recording.calls) {
    const hash = requestHashOf(call.request);
    if (byHash.has(hash)) {
      throw new Error(`The recording holds request ${hash} more than once`);
    }
    byHash.set(hash, call);
  }
  const misses: string[] = [];
  async function fetch(_input: string | URL | Request, init?: RequestInit): Promise<Response> {
    if (typeof init?.body !== "string") {
      throw new TypeError("A replayed model request carries no JSON body");
    }
    const requestHash = requestHashOf(JSON.parse(init.body));
    const call = byHash.get(requestHash);
    if (call === undefined) {
      misses.push(requestHash);
      return Response.json(
        { error: { code: "replay_divergence", message: `No recorded request ${requestHash}` } },
        { status: 404, headers: { "x-should-retry": "false" } },
      );
    }
    return new Response(eventStream(call.chunks), {
      headers: { "content-type": "text/event-stream" },
    });
  }
  return { fetch, misses };
}

function eventStream(chunks: readonly unknown[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const events = [...chunks.map((chunk) => JSON.stringify(chunk)), "[DONE]"];
  let next = 0;
  return new ReadableStream({
    pull(controller) {
      const event = events[next];
      next += 1;
      if (event === undefined) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(`data: ${event}\n\n`));
    },
  });
}

export function createReplayModel(recording: ModelRecording): ModelClient {
  const replay = replayFetch(recording);
  const model = createOpenAiModel({
    fetch: replay.fetch,
    baseURL: bailianBaseUrl,
    apiKey: "replay",
    model: recording.model,
  });
  return {
    async complete(request, options) {
      const missesBefore = replay.misses.length;
      try {
        return await model.complete(request, options);
      } catch (error) {
        const miss = replay.misses[missesBefore];
        if (miss !== undefined) {
          throw new ReplayDivergenceError(miss, { cause: error });
        }
        throw error;
      }
    },
  };
}
