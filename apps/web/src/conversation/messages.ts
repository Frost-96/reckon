import type { Message } from "../task-api.ts";

function keyOf({ turn, seq }: Message): string {
  return `${turn}:${seq}`;
}

export function mergeMessages(
  existing: readonly Message[],
  incoming: readonly Message[],
): Message[] {
  const byKey = new Map<string, Message>();
  for (const message of [...existing, ...incoming]) {
    byKey.set(keyOf(message), message);
  }
  return [...byKey.values()].sort((a, b) => a.turn - b.turn || a.seq - b.seq);
}
