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

function summarize(
  events: readonly TimelineEvent[],
  marks: ReadonlyMap<number, TimelineMark>,
): TurnSummary {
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
    faults: events.filter((event) => isFault(marks.get(event.id)?.moment ?? null)).length,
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
  const marks = timelineMarks(events);
  const turns = [...new Set([...events, ...messages].map(({ turn }) => turn))].sort(
    (a, b) => a - b,
  );
  return turns.map((turn) => {
    const own = events.filter((event) => event.turn === turn);
    const said = messages.find((message) => message.turn === turn && message.role === "customer");
    return {
      turn,
      customerSaid: said?.content ?? null,
      events: own,
      summary: summarize(own, marks),
    };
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

export type Moment =
  | { kind: "lease_expired"; instance: number }
  | { kind: "taken_over"; instance: number; from: number }
  | { kind: "fenced"; instance: number; by: number | null }
  | { kind: "write_unknown" };

export function isFault(moment: Moment | null): boolean {
  return moment !== null && moment.kind !== "taken_over";
}

export interface TimelineMark {
  instance: number | null;
  moment: Moment | null;
}

type LeaseEvent = Extract<TimelineEvent, { kind: "lease" }>;

interface LeaseHolders {
  expired: ReadonlyMap<number, number>;
  claimed: ReadonlyMap<number, number>;
}

function momentOf(event: LeaseEvent, instance: number, holders: LeaseHolders): Moment | null {
  if (event.event === "expired") {
    return { kind: "lease_expired", instance };
  }
  if (event.event === "fenced") {
    return { kind: "fenced", instance, by: holders.claimed.get(event.version + 1) ?? null };
  }
  const from = holders.expired.get(event.version - 1);
  if (event.event === "claimed" && from !== undefined) {
    return { kind: "taken_over", instance, from };
  }
  return null;
}

export function timelineMarks(events: readonly TimelineEvent[]): ReadonlyMap<number, TimelineMark> {
  const leases = events.filter((event): event is LeaseEvent => event.kind === "lease");
  const instances = new Map<string, number>();
  for (const { owner } of leases) {
    instances.set(owner, instances.get(owner) ?? instances.size + 1);
  }
  const instanceOf = (event: LeaseEvent) => instances.get(event.owner) ?? 0;
  const holdersOf = (kind: LeaseEvent["event"]) =>
    new Map(
      leases
        .filter((event) => event.event === kind)
        .map((event) => [event.version, instanceOf(event)]),
    );
  const holders = { expired: holdersOf("expired"), claimed: holdersOf("claimed") };
  return new Map(
    events.map((event): [number, TimelineMark] => {
      if (event.kind !== "lease") {
        const unknown = event.kind === "write_intent" && event.to === "UNKNOWN";
        return [event.id, { instance: null, moment: unknown ? { kind: "write_unknown" } : null }];
      }
      const instance = instanceOf(event);
      return [event.id, { instance, moment: momentOf(event, instance, holders) }];
    }),
  );
}
