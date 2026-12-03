import type { ServiceUnavailable, ToolError, ToolOutcome, WriteOutcome } from "@reckon/kernel";

export type LookupOutcome = { answered: true; body: unknown } | { answered: false };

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

async function unavailableIf(response: Response): Promise<ServiceUnavailable | undefined> {
  if (response.status !== 503) {
    return undefined;
  }
  const body: unknown = await response.json().catch(() => undefined);
  const error: ToolError = isBusinessError(body)
    ? body.error
    : { code: "SERVICE_UNAVAILABLE", message: `${response.url} answered 503` };
  return { status: "unavailable", error };
}

export function createBusinessService(baseUrl: string): BusinessService {
  const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return {
    async get(path, signal) {
      const response = await fetch(new URL(path, base), { signal });
      const unavailable = await unavailableIf(response);
      if (unavailable !== undefined) {
        return unavailable;
      }
      const body: unknown = await response.json();
      if (response.ok) {
        return { ok: true, value: body };
      }
      if (businessErrorStatuses.has(response.status) && isBusinessError(body)) {
        return { ok: false, error: body.error };
      }
      throw new Error(`GET ${path} failed with ${response.status}: ${JSON.stringify(body)}`);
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
        const unavailable = await unavailableIf(response);
        if (unavailable !== undefined) {
          return unavailable;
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
      throw new Error(`POST ${path} failed with ${status}: ${JSON.stringify(body)}`);
    },
    async lookUp(path, signal) {
      try {
        const response = await fetch(new URL(path, base), { signal });
        if (!response.ok) {
          return { answered: false };
        }
        return { answered: true, body: await response.json() };
      } catch (error) {
        if (signal.aborted) {
          throw error;
        }
        return { answered: false };
      }
    },
  };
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
