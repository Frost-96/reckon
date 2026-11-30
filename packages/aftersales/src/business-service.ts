import type { ServiceUnavailable, ToolError, ToolOutcome, WriteOutcome } from "@reckon/kernel";

// What the business service answered to a lookup; answered: false when it gave no answer.
export type LookupOutcome = { answered: true; body: unknown } | { answered: false };

// HTTP access to the business service (the mock in experiments).
export interface BusinessService {
  get(path: string, signal: AbortSignal): Promise<ToolOutcome | ServiceUnavailable>;
  // A write under the idempotency key; the operation ID serves as the key, so sending it again
  // with the same parameters is answered with the first commit instead of writing twice.
  post(
    path: string,
    body: unknown,
    options: { idempotencyKey: string; signal: AbortSignal },
  ): Promise<WriteOutcome>;
  // A read for verification: an unreachable or failing service is an answer of its own here.
  lookUp(path: string, signal: AbortSignal): Promise<LookupOutcome>;
}

const businessErrorStatuses = new Set([404, 422]);

// 503: the service turned the request away before handling it, so the kernel may retry it.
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
      // Business answers like "not found" go to the model; anything else is not ours to explain.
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
        // Cut off by the caller, e.g. the kernel's timeout: the caller knows what that means.
        if (signal.aborted) {
          throw error;
        }
        // The request went out but no full answer came back: it may have been committed.
        return { status: "unknown" };
      }
      if (status === 201) {
        return { status: "done", result: body };
      }
      if (status === 422 && isBusinessError(body)) {
        // The idempotency key, our operation ID, already stands for a write with other parameters.
        return body.error.code === "IDEMPOTENCY_KEY_PARAMETER_MISMATCH"
          ? { status: "parameter_mismatch", error: body.error }
          : { status: "rejected", error: body.error };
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

// Reshapes an answer's value; errors and unavailability pass through unchanged.
export function mapValue(
  outcome: ToolOutcome | ServiceUnavailable,
  reshape: (value: unknown) => unknown,
): ToolOutcome | ServiceUnavailable {
  return "ok" in outcome && outcome.ok ? { ok: true, value: reshape(outcome.value) } : outcome;
}

export function pathOf(...segments: string[]): string {
  return segments.map(encodeURIComponent).join("/");
}
