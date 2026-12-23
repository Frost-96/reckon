import { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError } from "openai";
import { expect, test } from "vitest";
import { classifyModelApiError } from "./model-api-errors.ts";

function answered(status: number, code?: string): APIError {
  const body = code === undefined ? undefined : { error: { code, message: `${code} happened` } };
  return APIError.generate(status, body, undefined, new Headers());
}

const transient: [string, unknown, { status?: number; code?: string }][] = [
  ["a connection failure", new APIConnectionError({ message: "fetch failed" }), {}],
  ["a timeout", new APIConnectionTimeoutError(), {}],
  ["HTTP 500", answered(500, "InternalError"), { status: 500, code: "InternalError" }],
  ["HTTP 503 without a body", answered(503), { status: 503 }],
  [
    "HTTP 429 Throttling.RateQuota",
    answered(429, "Throttling.RateQuota"),
    { status: 429, code: "Throttling.RateQuota" },
  ],
  [
    "HTTP 429 Throttling.BurstRate",
    answered(429, "Throttling.BurstRate"),
    { status: 429, code: "Throttling.BurstRate" },
  ],
  [
    "HTTP 429 Throttling.Concurrency",
    answered(429, "Throttling.Concurrency"),
    { status: 429, code: "Throttling.Concurrency" },
  ],
  ["HTTP 429 Throttling", answered(429, "Throttling"), { status: 429, code: "Throttling" }],
  [
    "HTTP 429 limit_requests",
    answered(429, "limit_requests"),
    { status: 429, code: "limit_requests" },
  ],
];

test.each(transient)("%s is transient", (_what, error, facts) => {
  expect(classifyModelApiError(error)).toEqual({ kind: "transient", ...facts });
});

const persistent: [string, unknown, { status?: number; code?: string }][] = [
  [
    "HTTP 429 insufficient_quota",
    answered(429, "insufficient_quota"),
    { status: 429, code: "insufficient_quota" },
  ],
  [
    "HTTP 429 Throttling.AllocationQuota",
    answered(429, "Throttling.AllocationQuota"),
    { status: 429, code: "Throttling.AllocationQuota" },
  ],
  ["HTTP 429 Arrearage", answered(429, "Arrearage"), { status: 429, code: "Arrearage" }],
  ["HTTP 429 without a code", answered(429), { status: 429 }],
  ["HTTP 401", answered(401, "invalid_api_key"), { status: 401, code: "invalid_api_key" }],
  ["HTTP 403", answered(403, "AccessDenied"), { status: 403, code: "AccessDenied" }],
  [
    "HTTP 400",
    answered(400, "invalid_parameter_error"),
    { status: 400, code: "invalid_parameter_error" },
  ],
  ["HTTP 404", answered(404, "model_not_found"), { status: 404, code: "model_not_found" }],
  [
    "an error event in the stream with an unknown code",
    new APIError(undefined, { code: "SomethingNew", message: "?" }, undefined, new Headers()),
    { code: "SomethingNew" },
  ],
];

test.each(persistent)("%s is persistent", (_what, error, facts) => {
  expect(classifyModelApiError(error)).toEqual({ kind: "persistent", ...facts });
});

test("an error type stands in for a missing error code", () => {
  const error = APIError.generate(
    429,
    { error: { type: "limit_requests", message: "slow down" } },
    undefined,
    new Headers(),
  );

  expect(classifyModelApiError(error)).toEqual({
    kind: "transient",
    status: 429,
    code: "limit_requests",
  });
});

test.each([
  ["an abort", new APIUserAbortError()],
  ["an error of our own code", new Error("executor dropped")],
  ["a thrown string", "boom"],
])("%s is not a model API error", (_what, error) => {
  expect(classifyModelApiError(error)).toBeUndefined();
});
