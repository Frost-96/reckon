import type { ServiceUnavailable, ToolOutcome, WriteOutcome } from "@reckon/kernel";

export type LookupOutcome =
  | { status: "found"; body: unknown }
  | { status: "refused" }
  | ServiceUnavailable;

export interface BusinessService {
  get(path: string, signal: AbortSignal): Promise<ToolOutcome | ServiceUnavailable>;
  post(
    path: string,
    body: unknown,
    options: { idempotencyKey: string; signal: AbortSignal },
  ): Promise<WriteOutcome>;
  lookUp(path: string, signal: AbortSignal): Promise<LookupOutcome>;
}

const businessErrorStatuses = new Set([404, 422]);

function unavailable(message: string): ServiceUnavailable {
  return { status: "unavailable", error: { code: "SERVICE_UNAVAILABLE", message } };
}

async function turnedAway(response: Response): Promise<ServiceUnavailable | undefined> {
  if (response.status !== 503) {
    return undefined;
  }
  const body: unknown = await response.json().catch(() => undefined);
  return isBusinessError(body)
    ? { status: "unavailable", error: body.error }
    : unavailable(`${response.url} answered 503`);
}

type ReadAnswer = { status: "answered"; httpStatus: number; ok: boolean; body: unknown };

async function read(url: URL, signal: AbortSignal): Promise<ReadAnswer | ServiceUnavailable> {
  try {
    const response = await fetch(url, { signal });
    const away = await turnedAway(response);
    if (away !== undefined) {
      return away;
    }
    if (response.status >= 500) {
      await response.body?.cancel();
      return unavailable(`${url} answered ${response.status}`);
    }
    const { status: httpStatus, ok } = response;
    const body: unknown = ok ? await response.json() : await response.json().catch(() => undefined);
    return { status: "answered", httpStatus, ok, body };
  } catch (error) {
    if (signal.aborted) {
      throw error;
    }
    return unavailable(`${url} gave no usable answer: ${error}`);
  }
}

export function createBusinessService(baseUrl: string): BusinessService {
  const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return {
    async get(path, signal) {
      const answer = await read(new URL(path, base), signal);
      if (answer.status === "unavailable") {
        return answer;
      }
      const { httpStatus, ok, body } = answer;
      if (ok) {
        return { ok: true, value: body };
      }
      if (businessErrorStatuses.has(httpStatus) && isBusinessError(body)) {
        return { ok: false, error: body.error };
      }
      throw new Error(`GET ${path} failed with ${httpStatus}: ${JSON.stringify(body)}`);
    },
    async post(path, requestBody, { idempotencyKey, signal }) {
      let status: number;
      let body: unknown;
      try {
        const response = await fetch(new URL(path, base), {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": idempotencyKey },
          body: JSON.stringify(requestBody),
          signal,
        });
        const away = await turnedAway(response);
        if (away !== undefined) {
          return away;
        }
        status = response.status;
        body = await response.json();
      } catch (error) {
        if (signal.aborted) {
          throw error;
        }
        return { status: "unknown" };
      }
      if (status === 201) {
        return { status: "done", result: body };
      }
      if (status === 422 && isBusinessError(body)) {
        switch (body.error.code) {
          case "IDEMPOTENCY_KEY_PARAMETER_MISMATCH":
            return { status: "parameter_mismatch", error: body.error };
          case "DEADLINE_EXCEEDED":
            return { status: "deadline_exceeded", error: body.error };
          default:
            return { status: "rejected", error: body.error };
        }
      }
      if (status >= 500 || isConcurrentRequest(status, body)) {
        return { status: "unknown" };
      }
      throw new Error(`POST ${path} failed with ${status}: ${JSON.stringify(body)}`);
    },
    async lookUp(path, signal) {
      const answer = await read(new URL(path, base), signal);
      if (answer.status === "unavailable") {
        return answer;
      }
      return answer.ok ? { status: "found", body: answer.body } : { status: "refused" };
    },
  };
}

function isConcurrentRequest(status: number, body: unknown): boolean {
  return (
    status === 409 && isBusinessError(body) && body.error.code === "IDEMPOTENCY_CONCURRENT_REQUEST"
  );
}

function isBusinessError(body: unknown): body is { error: { code: string; message: string } } {
  if (typeof body !== "object" || body === null || !("error" in body)) {
    return false;
  }
  const { error } = body;
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    "message" in error &&
    typeof error.message === "string"
  );
}

export function mapValue(
  outcome: ToolOutcome | ServiceUnavailable,
  reshape: (value: unknown) => unknown,
): ToolOutcome | ServiceUnavailable {
  return "ok" in outcome && outcome.ok ? { ok: true, value: reshape(outcome.value) } : outcome;
}

export function pathOf(...segments: string[]): string {
  return segments.map(encodeURIComponent).join("/");
}
