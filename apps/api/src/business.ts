import type { WriteIntent, WriteIntentState } from "@reckon/kernel";

export type Consistency = "consistent" | "inconsistent" | "check_manually" | "pending";

export interface ClientRefRecord {
  clientRef: string | null;
  returnShipment: { clientRef: string } | null;
}

type JudgedIntent = Pick<WriteIntent, "operationId" | "tool" | "operation" | "state">;

function consistencyOf(state: WriteIntentState, recorded: boolean): Consistency {
  switch (state) {
    case "PREPARED":
    case "SENT":
    case "UNKNOWN":
      return "pending";
    case "CONFIRMED":
    case "VERIFIED_DONE":
      return recorded ? "consistent" : "inconsistent";
    case "VERIFIED_ABSENT":
    case "REJECTED":
      return recorded ? "inconsistent" : "consistent";
    case "CANCELLED":
    case "HANDOFF":
      return recorded ? "check_manually" : "consistent";
  }
}

function recordedClientRefs(records: readonly ClientRefRecord[]): Set<string> {
  return new Set(
    records.flatMap(({ clientRef, returnShipment }) =>
      [clientRef, returnShipment?.clientRef].filter((ref) => typeof ref === "string"),
    ),
  );
}

export function judgeWriteIntents(
  intents: readonly JudgedIntent[],
  records: readonly ClientRefRecord[],
): Array<JudgedIntent & { consistency: Consistency }> {
  const recorded = recordedClientRefs(records);
  return intents.map(({ operationId, tool, operation, state }) => ({
    operationId,
    tool,
    operation,
    state,
    consistency: consistencyOf(state, recorded.has(operationId)),
  }));
}
