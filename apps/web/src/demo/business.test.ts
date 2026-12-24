import { expect, test } from "vitest";
import type { TimelineEntry, TimelineEvent } from "../task-api.ts";
import { consistencyOfTask, fencedLeaseCount, refreshesBusiness } from "./business.ts";
import type { JudgedIntent } from "./demo-api.ts";

let nextId = 0;

function at(entry: TimelineEntry): TimelineEvent {
  nextId += 1;
  return {
    ...entry,
    id: nextId,
    at: new Date(Date.UTC(2026, 11, 15, 10, 0, nextId)).toISOString(),
  };
}

function lease(event: "claimed" | "expired" | "rebuilt" | "resumed" | "fenced"): TimelineEvent {
  return at({ kind: "lease", turn: 1, version: nextId, event, owner: "executor-a" });
}

function intent(operationId: string, consistency: JudgedIntent["consistency"]): JudgedIntent {
  return {
    operationId,
    tool: "submit_return",
    operation: "create_aftersales",
    state: "CONFIRMED",
    consistency,
  };
}

test("the fenced count counts the timeline's fenced lease events, and nothing else", () => {
  expect(fencedLeaseCount([lease("claimed"), lease("expired"), lease("rebuilt")])).toBe(0);
  expect(
    fencedLeaseCount([lease("claimed"), lease("fenced"), lease("resumed"), lease("fenced")]),
  ).toBe(2);
});

test("write intent, recheck and handoff events refresh the business records; steps and leases do not", () => {
  const events = [
    at({
      kind: "write_intent",
      turn: 1,
      operationId: "op-1",
      tool: "submit_return",
      operation: "create_aftersales",
      from: null,
      to: "PREPARED",
      parameters: {},
      deadline: null,
      result: null,
      error: null,
    }),
    at({
      kind: "recheck",
      version: 1,
      turn: 1,
      afterSeq: 2,
      reads: [],
      changes: [],
      disposition: "continue",
      reason: null,
    }),
    at({
      kind: "handoff",
      turn: 1,
      info: {
        reason: "x",
        trigger: null,
        customerRequest: { messages: [], confirmed: null },
        writeIntents: [],
        lastAgentMessage: null,
        nextStep: "y",
      },
      summary: "z",
    }),
    at({
      kind: "tool_step",
      turn: 1,
      seq: 1,
      status: "ok",
      attempt: 1,
      tool: "query_order",
      arguments: "{}",
      output: {},
    }),
    lease("fenced"),
  ];

  expect(events.map(refreshesBusiness)).toEqual([true, true, true, false, false]);
});

test("the task agrees with the business records when every write intent is consistent, and there is nothing to name", () => {
  expect(consistencyOfTask([intent("op-1", "consistent"), intent("op-2", "consistent")])).toEqual({
    verdict: "consistent",
    named: [],
  });
  expect(consistencyOfTask([])).toEqual({ verdict: "consistent", named: [] });
});

test("one inconsistent write intent makes the task inconsistent, and the badge names it and any to check by hand", () => {
  const lost = intent("op-lost", "inconsistent");
  const handedOff = intent("op-handed-off", "check_manually");

  expect(
    consistencyOfTask([intent("op-1", "consistent"), handedOff, intent("op-2", "pending"), lost]),
  ).toEqual({ verdict: "inconsistent", named: [handedOff, lost] });
});

test("without an inconsistency, a write intent to check by hand outranks one still pending", () => {
  const handedOff = intent("op-handed-off", "check_manually");

  expect(consistencyOfTask([intent("op-1", "pending"), handedOff])).toEqual({
    verdict: "check_manually",
    named: [handedOff],
  });
  expect(consistencyOfTask([intent("op-1", "consistent"), intent("op-2", "pending")])).toEqual({
    verdict: "pending",
    named: [],
  });
});
