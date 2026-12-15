import type { TimelineEvent } from "../task-api.ts";
import type { Consistency, JudgedIntent } from "./demo-api.ts";

export function staleRequestsFenced(events: readonly TimelineEvent[]): number {
  return events.filter((event) => event.kind === "lease" && event.event === "fenced").length;
}

export function refreshesBusiness(event: TimelineEvent): boolean {
  return event.kind === "write_intent" || event.kind === "recheck" || event.kind === "handoff";
}

const precedence: readonly Consistency[] = [
  "inconsistent",
  "check_manually",
  "pending",
  "consistent",
];

export function consistencyOfTask(intents: readonly JudgedIntent[]): {
  verdict: Consistency;
  named: JudgedIntent[];
} {
  const verdict =
    precedence.find((candidate) => intents.some(({ consistency }) => consistency === candidate)) ??
    "consistent";
  return {
    verdict,
    named: intents.filter(
      ({ consistency }) => consistency === "inconsistent" || consistency === "check_manually",
    ),
  };
}
