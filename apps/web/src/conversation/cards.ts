import type { Message } from "../task-api.ts";

export type ConfirmationCardState = "pending" | "confirmed" | "superseded";

export function confirmationCardStates(
  messages: readonly Message[],
): Map<number, ConfirmationCardState> {
  const confirmed = new Set(
    messages.flatMap(({ payload }) => (payload?.kind === "confirmation" ? [payload.seq] : [])),
  );
  const requests = messages.filter(({ payload }) => payload?.kind === "confirmation_request");
  const latest = requests.at(-1);
  return new Map(
    requests.map(({ seq }): [number, ConfirmationCardState] => {
      if (confirmed.has(seq)) {
        return [seq, "confirmed"];
      }
      return [seq, seq === latest?.seq ? "pending" : "superseded"];
    }),
  );
}
