import { expect, test } from "vitest";
import type { Message, TimelineEntry, TimelineEvent, WriteIntentState } from "../task-api.ts";
import {
  describeWriteIntentChange,
  groupTurns,
  mergeTimeline,
  timelineMarks,
  writeIntentsOf,
} from "./timeline.ts";

function lease(
  id: number,
  at: string,
  turn: number,
  event: "claimed" | "expired" | "rebuilt" | "resumed" | "fenced" = "claimed",
  owner = "executor-a",
): TimelineEvent {
  return { id, at: `2026-12-15T10:00:${at}Z`, kind: "lease", turn, version: id, event, owner };
}

test("events pushed before a disconnect and listed again after reconnecting are kept once, none lost", () => {
  const pushedBeforeDisconnect = [lease(1, "00.000", 1), lease(2, "01.000", 1)];
  const listedAfterReconnect = [
    lease(1, "00.000", 1),
    lease(2, "01.000", 1),
    lease(3, "02.000", 1, "expired"),
    lease(4, "03.000", 1, "claimed", "executor-b"),
  ];
  const pushedAfterReconnect = [lease(4, "03.000", 1, "claimed", "executor-b")];

  const merged = mergeTimeline(
    mergeTimeline(pushedBeforeDisconnect, listedAfterReconnect),
    pushedAfterReconnect,
  );

  expect(merged.map(({ id }) => id)).toEqual([1, 2, 3, 4]);
});

test("events sort by time, and by id within the same millisecond, whatever order they arrive in", () => {
  const merged = mergeTimeline(
    [lease(9, "05.120", 2), lease(7, "05.120", 2)],
    [lease(3, "01.000", 1), lease(8, "04.999", 2)],
  );

  expect(merged.map(({ id }) => id)).toEqual([3, 8, 7, 9]);
});

let nextId = 100;

function at<Entry extends TimelineEntry>(entry: Entry): Entry & { id: number; at: string } {
  nextId += 1;
  return {
    ...entry,
    id: nextId,
    at: new Date(Date.UTC(2026, 11, 15, 10, 0, 0, nextId * 10)).toISOString(),
  };
}

function step(turn: number, seq: number, status: "ok" | "error" = "ok"): TimelineEvent {
  return at({
    kind: "tool_step",
    turn,
    seq,
    status,
    attempt: 1,
    tool: "query_order",
    arguments: "{}",
    output: {},
  });
}

function leaseOf(
  turn: number,
  event: "claimed" | "expired" | "rebuilt" | "resumed" | "fenced",
  owner: string,
) {
  return at({ kind: "lease", turn, version: 1, event, owner });
}

function intent(
  turn: number,
  from: WriteIntentState | null,
  to: WriteIntentState,
  operation = "create_aftersales",
) {
  return at({
    kind: "write_intent",
    turn,
    operationId: `op-${operation}`,
    tool: "submit_return",
    operation,
    from,
    to,
    parameters: {},
    deadline: null,
    result: null,
    error: null,
  });
}

function customer(turn: number, content: string): Message {
  return {
    turn,
    seq: 0,
    role: "customer",
    content,
    payload: null,
    createdAt: "2026-12-15T10:00:00.000Z",
  };
}

test("each turn groups its own events under what the customer said in that turn, the claim that opens it included", () => {
  const events = [
    leaseOf(1, "claimed", "executor-a"),
    step(1, 1),
    leaseOf(2, "claimed", "executor-a"),
    step(2, 1),
  ];

  const groups = groupTurns(events, [customer(1, "我想退电水壶"), customer(2, "不想要了")]);

  expect(
    groups.map(({ turn, customerSaid, events }) => ({
      turn,
      customerSaid,
      kinds: events.map(({ kind }) => kind),
    })),
  ).toEqual([
    { turn: 1, customerSaid: "我想退电水壶", kinds: ["lease", "tool_step"] },
    { turn: 2, customerSaid: "不想要了", kinds: ["lease", "tool_step"] },
  ]);
});

test("a turn the customer has just opened shows up before its first event does", () => {
  const groups = groupTurns(
    [leaseOf(1, "claimed", "executor-a")],
    [customer(1, "退货"), customer(2, "确认")],
  );

  expect(groups.map(({ turn, events }) => [turn, events.length])).toEqual([
    [1, 1],
    [2, 0],
  ]);
});

test("a turn whose executor was killed is marked with the fault and the takeover, and stays quiet otherwise", () => {
  const events = [
    leaseOf(1, "claimed", "executor-a"),
    step(1, 1),
    leaseOf(2, "claimed", "executor-a"),
    intent(2, null, "PREPARED"),
    leaseOf(2, "expired", "executor-a"),
    leaseOf(2, "claimed", "executor-b"),
    leaseOf(2, "rebuilt", "executor-b"),
    at({
      kind: "recheck",
      turn: 2,
      version: 2,
      afterSeq: 3,
      reads: [],
      changes: [],
      disposition: "continue",
      reason: null,
    }),
    leaseOf(2, "resumed", "executor-b"),
    intent(2, "PREPARED", "SENT"),
    intent(2, "SENT", "CONFIRMED"),
  ];

  const [quiet, faulted] = groupTurns(events, [customer(1, "退货"), customer(2, "确认")]);

  expect(quiet?.summary).toEqual({
    faults: 0,
    recovered: false,
    disposition: null,
    handedOff: false,
    writeIntents: [],
  });
  expect(faulted?.summary).toEqual({
    faults: 1,
    recovered: true,
    disposition: "continue",
    handedOff: false,
    writeIntents: [{ operation: "create_aftersales", state: "CONFIRMED" }],
  });
});

test("a write response lost in transit counts as a fault of its turn", () => {
  const events = [
    intent(1, null, "PREPARED"),
    intent(1, "PREPARED", "SENT"),
    intent(1, "SENT", "UNKNOWN"),
    intent(1, "UNKNOWN", "VERIFIED_DONE"),
    intent(1, null, "PREPARED", "create_return_shipment"),
  ];

  const [group] = groupTurns(events, [customer(1, "确认")]);

  expect(group?.summary.faults).toBe(1);
  expect(group?.summary.writeIntents).toEqual([
    { operation: "create_aftersales", state: "VERIFIED_DONE" },
    { operation: "create_return_shipment", state: "PREPARED" },
  ]);
});

test("the write intent panel shows each intent's current state and the path it took, across turns", () => {
  const events = [
    intent(3, null, "PREPARED"),
    intent(3, "PREPARED", "SENT"),
    intent(3, "SENT", "UNKNOWN"),
    leaseOf(3, "expired", "executor-a"),
    intent(3, "UNKNOWN", "VERIFIED_DONE"),
    intent(3, null, "PREPARED", "create_return_shipment"),
    intent(4, "PREPARED", "SENT", "create_return_shipment"),
  ];

  expect(
    writeIntentsOf(events).map(({ operation, state, history }) => ({
      operation,
      state,
      history: history.map((entry) => entry.state),
    })),
  ).toEqual([
    {
      operation: "create_aftersales",
      state: "VERIFIED_DONE",
      history: ["PREPARED", "SENT", "UNKNOWN", "VERIFIED_DONE"],
    },
    {
      operation: "create_return_shipment",
      state: "SENT",
      history: ["PREPARED", "SENT"],
    },
  ]);
});

function replaced(turn: number, parameters: unknown) {
  return at({
    kind: "write_intent",
    turn,
    operationId: "op-create_aftersales",
    tool: "submit_return",
    operation: "create_aftersales",
    from: "PREPARED",
    to: "PREPARED",
    parameters,
    deadline: null,
    result: null,
    error: null,
  });
}

test("a write intent whose parameters were replaced while PREPARED shows the replacement in its path, between its states", () => {
  const events = [
    intent(2, null, "PREPARED"),
    replaced(3, { returnFeeCents: 1200 }),
    intent(3, "PREPARED", "SENT"),
  ];

  expect(
    writeIntentsOf(events).map(({ state, history }) => ({
      state,
      history: history.map(({ state, change }) => [change, state]),
    })),
  ).toEqual([
    {
      state: "SENT",
      history: [
        ["state", "PREPARED"],
        ["parameters", "PREPARED"],
        ["state", "SENT"],
      ],
    },
  ]);
});

test("the timeline describes a state transition by its path, and a parameter replacement by the parameters it now holds", () => {
  expect(describeWriteIntentChange(intent(1, null, "PREPARED"))).toBe("新建 → PREPARED");
  expect(describeWriteIntentChange(intent(1, "SENT", "UNKNOWN"))).toBe("SENT → UNKNOWN");
  expect(describeWriteIntentChange(replaced(3, { returnFeeCents: 1200 }))).toBe(
    '参数已更新，仍为 PREPARED：{"returnFeeCents":1200}',
  );
});

test("executor processes are told apart as instance 1, 2… in the order they first held the task", () => {
  const events = [
    lease(1, "00.000", 1, "claimed", "host-a-1111"),
    lease(2, "01.000", 1, "expired", "host-a-1111"),
    lease(3, "02.000", 1, "claimed", "host-a-2222"),
    lease(4, "03.000", 2, "claimed", "host-a-2222"),
  ];

  const marks = timelineMarks(events);

  expect(events.map(({ id }) => marks.get(id)?.instance)).toEqual([1, 1, 2, 2]);
});

test("a killed instance's expired lease is a fault, and the claim of the next lease version is a takeover from it", () => {
  const events = [
    lease(1, "00.000", 1, "claimed", "host-a-1111"),
    lease(2, "01.000", 2, "claimed", "host-a-1111"),
    lease(3, "02.000", 2, "expired", "host-a-1111"),
    lease(4, "03.000", 2, "claimed", "host-b-3333"),
    lease(5, "04.000", 2, "rebuilt", "host-b-3333"),
    lease(6, "05.000", 3, "claimed", "host-b-3333"),
  ];

  const marks = timelineMarks(events);

  expect(events.map(({ id }) => marks.get(id)?.moment ?? null)).toEqual([
    null,
    null,
    { kind: "lease_expired", instance: 1 },
    { kind: "taken_over", instance: 2, from: 1 },
    null,
    null,
  ]);
});

test("a stalled instance that wakes after the takeover and is fenced off is a fault naming that old instance", () => {
  const events = [
    { ...lease(1, "00.000", 1, "claimed", "host-a-1111"), version: 1 },
    { ...lease(2, "01.000", 1, "expired", "host-a-1111"), version: 1 },
    { ...lease(3, "02.000", 1, "claimed", "host-b-3333"), version: 2 },
    { ...lease(4, "03.000", 2, "fenced", "host-a-1111"), version: 1 },
  ];

  const marks = timelineMarks(events);

  expect(marks.get(4)?.moment).toEqual({ kind: "fenced", instance: 1, by: 2 });
});

test("a turn in which a stalled instance woke and was fenced off counts that as a fault, so it opens on its own", () => {
  const groups = groupTurns([leaseOf(4, "claimed", "host-b"), leaseOf(4, "fenced", "host-a")], []);

  expect(groups[0]?.summary.faults).toBe(1);
});

test("a write whose response was lost is a fault moment; its later verification is not", () => {
  const lost = intent(3, "SENT", "UNKNOWN");
  const verified = intent(3, "UNKNOWN", "VERIFIED_DONE");

  const marks = timelineMarks([intent(3, null, "PREPARED"), lost, verified]);

  expect(marks.get(lost.id)?.moment).toEqual({ kind: "write_unknown" });
  expect(marks.get(verified.id)?.moment).toBeNull();
});
