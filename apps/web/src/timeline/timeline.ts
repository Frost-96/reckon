import type { DispositionKind, Message, TimelineEvent, WriteIntentState } from "../task-api.ts";

function compareEvents(a: TimelineEvent, b: TimelineEvent): number {
  return Date.parse(a.at) - Date.parse(b.at) || a.id - b.id;
}

export function mergeTimeline(
  existing: readonly TimelineEvent[],
  incoming: readonly TimelineEvent[],
): TimelineEvent[] {
  const byId = new Map<number, TimelineEvent>();
  for (const event of [...existing, ...incoming]) {
    byId.set(event.id, event);
  }
  return [...byId.values()].sort(compareEvents);
}

export interface TurnSummary {
  faults: number;
  recovered: boolean;
  disposition: DispositionKind | null;
  handedOff: boolean;
  writeIntents: { operation: string; state: WriteIntentState }[];
}

export interface TurnGroup {
  turn: number;
  customerSaid: string | null;
  events: TimelineEvent[];
  summary: TurnSummary;
}

function isFault(event: TimelineEvent): boolean {
  return (
    (event.kind === "lease" && event.event === "expired") ||
    (event.kind === "write_intent" && event.to === "UNKNOWN")
  );
}

function summarize(events: readonly TimelineEvent[]): TurnSummary {
  const intents = new Map<string, { operation: string; state: WriteIntentState }>();
  let disposition: DispositionKind | null = null;
  for (const event of events) {
    if (event.kind === "write_intent") {
      intents.set(event.operationId, { operation: event.operation, state: event.to });
    }
    if (event.kind === "recheck") {
      disposition = event.disposition;
    }
  }
  return {
    faults: events.filter(isFault).length,
    recovered: events.some((event) => event.kind === "lease" && event.event === "rebuilt"),
    disposition,
    handedOff: events.some((event) => event.kind === "handoff"),
    writeIntents: [...intents.values()],
  };
}

export function groupTurns(
  events: readonly TimelineEvent[],
  messages: readonly Message[],
): TurnGroup[] {
  const turns = [...new Set([...events, ...messages].map(({ turn }) => turn))].sort(
    (a, b) => a - b,
  );
  return turns.map((turn) => {
    const own = events.filter((event) => event.turn === turn);
    const said = messages.find((message) => message.turn === turn && message.role === "customer");
    return { turn, customerSaid: said?.content ?? null, events: own, summary: summarize(own) };
  });
}

type WriteIntentEvent = Extract<TimelineEvent, { kind: "write_intent" }>;

export type WriteIntentChange = "state" | "parameters";

function changeOf(event: WriteIntentEvent): WriteIntentChange {
  return event.from === event.to ? "parameters" : "state";
}

export function describeWriteIntentChange(event: WriteIntentEvent): string {
  return changeOf(event) === "parameters"
    ? `参数已更新，仍为 ${event.to}：${JSON.stringify(event.parameters)}`
    : `${event.from ?? "新建"} → ${event.to}`;
}

export interface WriteIntentView {
  operationId: string;
  tool: string;
  operation: string;
  state: WriteIntentState;
  history: { eventId: number; state: WriteIntentState; change: WriteIntentChange }[];
  deadline: string | null;
  result: unknown;
  error: WriteIntentEvent["error"];
}

export function writeIntentsOf(events: readonly TimelineEvent[]): WriteIntentView[] {
  const byId = new Map<string, WriteIntentView>();
  for (const event of events) {
    if (event.kind !== "write_intent") {
      continue;
    }
    const { id, operationId, tool, operation, to, deadline, result, error } = event;
    const step = { eventId: id, state: to, change: changeOf(event) };
    const history = byId.get(operationId)?.history ?? [];
    byId.set(operationId, {
      operationId,
      tool,
      operation,
      state: to,
      history: [...history, step],
      deadline,
      result,
      error,
    });
  }
  return [...byId.values()];
}
