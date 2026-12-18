import { expect, test } from "vitest";
import { defenseAgainst } from "./stall-report.ts";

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
