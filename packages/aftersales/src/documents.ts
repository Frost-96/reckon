import type { WriteOutcome } from "@reckon/kernel";

function withoutDeadline(document: unknown): unknown {
  if (typeof document !== "object" || document === null || Array.isArray(document)) {
    return document;
  }
  const { deadline: _deadline, ...shown } = document as Record<string, unknown>;
  return shown;
}

export function shownAftersales(record: unknown): unknown {
  const shown = withoutDeadline(record);
  if (typeof shown !== "object" || shown === null || !("returnShipment" in shown)) {
    return shown;
  }
  return { ...shown, returnShipment: withoutDeadline(shown.returnShipment) };
}

export function shownReturnShipment(shipment: unknown): unknown {
  return withoutDeadline(shipment);
}

export async function showingDone(
  outcome: Promise<WriteOutcome>,
  show: (result: unknown) => unknown,
): Promise<WriteOutcome> {
  const settled = await outcome;
  return settled.status === "done" ? { ...settled, result: show(settled.result) } : settled;
}
