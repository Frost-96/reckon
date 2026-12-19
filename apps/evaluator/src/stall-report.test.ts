import { expect, test } from "vitest";
import {
  defenseAgainst,
  describeArrivals,
  idempotencyRaceFailures,
  type StallReport,
} from "./stall-report.ts";

test.each([
  ["committed", "not_stopped"],
  ["DEADLINE_EXCEEDED", "deadline"],
  ["replayed", "idempotency_key"],
  ["IDEMPOTENCY_CONCURRENT_REQUEST", "idempotency_key"],
  ["IDEMPOTENCY_KEY_PARAMETER_MISMATCH", "idempotency_key"],
  ["ACTIVE_AFTERSALES_EXISTS", "business_rule"],
  ["RETURN_SHIPMENT_EXISTS", "business_rule"],
  ["FEE_CHANGED", "business_rule"],
  ["IDEMPOTENCY_KEY_REQUIRED", "unclassified"],
  ["SOMETHING_NEW", "unclassified"],
])("a write request that ended %s was stopped by %s", (fate, defense) => {
  expect(defenseAgainst(fate)).toBe(defense);
});

const staleDeadline = "2026-12-19T10:00:05.000Z";
const resendDeadline = "2026-12-19T10:00:08.600Z";

function race(
  arrivals: readonly ("stale" | "resend")[],
  fates: readonly string[],
  overrides: Partial<StallReport> = {},
): StallReport {
  const requests = arrivals.map((who, index) => ({
    deadline: who === "stale" ? staleDeadline : resendDeadline,
    fate: fates[index] ?? "unsent",
    stale: who === "stale",
  }));
  return {
    fenced: true,
    staleRequest: requests.find((request) => request.stale)?.fate ?? null,
    requests,
    stoppedBy: null,
    contained: true,
    ...overrides,
  };
}

test.each([
  [
    "the resend committed first and the stale request was replayed",
    ["resend", "stale"],
    ["committed", "replayed"],
  ],
  [
    "the stale request committed first and the resend was replayed",
    ["stale", "resend"],
    ["committed", "replayed"],
  ],
  [
    "the stale request arrived while the resend was being committed",
    ["resend", "stale"],
    ["committed", "IDEMPOTENCY_CONCURRENT_REQUEST"],
  ],
  [
    "the resend arrived while the stale request was being committed",
    ["stale", "resend"],
    ["committed", "IDEMPOTENCY_CONCURRENT_REQUEST"],
  ],
] as const)("the idempotency key settled the race when %s", (_, arrivals, fates) => {
  expect(idempotencyRaceFailures(race(arrivals, fates))).toEqual([]);
});

test("a stale request refused past its deadline means the idempotency key never came into play", () => {
  expect(
    idempotencyRaceFailures(race(["resend", "stale"], ["committed", "DEADLINE_EXCEEDED"])),
  ).toEqual([
    "the idempotency key never came into play: the request built before the stall ended DEADLINE_EXCEEDED",
  ]);
});

test("both requests committing fails the race", () => {
  expect(idempotencyRaceFailures(race(["resend", "stale"], ["committed", "committed"]))).toEqual([
    "2 requests committed under one idempotency key",
  ]);
});

test("a race whose woken executor was not fenced fails", () => {
  expect(
    idempotencyRaceFailures(
      race(["resend", "stale"], ["committed", "replayed"], { fenced: false }),
    ),
  ).toEqual(["the woken executor's checkpoint was not fenced"]);
});

test("a stall that left no request behind leaves no race", () => {
  expect(idempotencyRaceFailures(race([], []))).toEqual([
    "the request built before the stall was never answered",
  ]);
});

test("a stale request with no resend beside it leaves no race", () => {
  expect(idempotencyRaceFailures(race(["stale"], ["committed"]))).toEqual([
    "no resend reached the business service",
  ]);
});

test("no stall report fails the race", () => {
  expect(idempotencyRaceFailures(undefined)).toEqual(["the stall was not reported"]);
});

test("the arrivals read in arrival order, naming the stale request and the resend, with the defense", () => {
  expect(
    describeArrivals(
      race(["stale", "resend"], ["committed", "replayed"], { stoppedBy: "idempotency_key" }),
    ),
  ).toBe("stale committed, then resend replayed; stopped by idempotency_key");
});

test("a stall with no request reads as none sent", () => {
  expect(describeArrivals(race([], []))).toBe("no request sent; stopped by nothing");
});
