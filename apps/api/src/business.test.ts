import type { WriteIntentState } from "@reckon/kernel";
import { expect, test } from "vitest";
import { judgeWriteIntents } from "./business.ts";

const createIntent = { tool: "submit_return", operation: "create_aftersales" };

function recordOf(clientRef: string | null, shipmentRef: string | null = null) {
  return {
    clientRef,
    returnShipment: shipmentRef === null ? null : { clientRef: shipmentRef },
  };
}

test.each<[WriteIntentState, "recorded" | "missing", string]>([
  ["VERIFIED_DONE", "recorded", "consistent"],
  ["CONFIRMED", "recorded", "consistent"],
  ["CONFIRMED", "missing", "inconsistent"],
  ["VERIFIED_DONE", "missing", "inconsistent"],
  ["VERIFIED_ABSENT", "recorded", "inconsistent"],
  ["REJECTED", "recorded", "inconsistent"],
  ["VERIFIED_ABSENT", "missing", "consistent"],
  ["REJECTED", "missing", "consistent"],
  ["HANDOFF", "recorded", "check_manually"],
  ["CANCELLED", "recorded", "check_manually"],
  ["HANDOFF", "missing", "consistent"],
  ["CANCELLED", "missing", "consistent"],
  ["UNKNOWN", "recorded", "pending"],
  ["UNKNOWN", "missing", "pending"],
  ["SENT", "recorded", "pending"],
  ["SENT", "missing", "pending"],
  ["PREPARED", "recorded", "pending"],
  ["PREPARED", "missing", "pending"],
])(
  "a %s write intent whose record is %s in the business service is %s",
  (state, record, consistency) => {
    const records = [recordOf("seeded-elsewhere"), recordOf(record === "recorded" ? "op-1" : null)];

    expect(judgeWriteIntents([{ operationId: "op-1", state, ...createIntent }], records)).toEqual([
      { operationId: "op-1", state, consistency, ...createIntent },
    ]);
  },
);

test("a return shipment's client ref counts as the record of the write intent that created it", () => {
  const shipIntent = { tool: "submit_return", operation: "create_return_shipment" };
  const records = [recordOf("op-create", "op-ship")];

  expect(
    judgeWriteIntents(
      [
        { operationId: "op-create", state: "CONFIRMED", ...createIntent },
        { operationId: "op-ship", state: "VERIFIED_DONE", ...shipIntent },
        { operationId: "op-ship-again", state: "VERIFIED_ABSENT", ...shipIntent },
      ],
      records,
    ).map(({ operationId, consistency }) => [operationId, consistency]),
  ).toEqual([
    ["op-create", "consistent"],
    ["op-ship", "consistent"],
    ["op-ship-again", "consistent"],
  ]);
});
