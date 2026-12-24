import { expect, test } from "vitest";
import { type Message, TaskApiError, type TimelineEvent } from "../task-api.ts";
import { demoRefusalOf, orderLinesOf } from "./demo.ts";

const returnRequest = {
  orderId: "O1",
  lineId: "L1",
  quantity: 1,
  reason: "不想要了",
  returnFeeCents: 800,
};

function confirmationRequest(seq: number, parameters: unknown): Message {
  return {
    turn: 2,
    seq,
    role: "agent",
    content: "请确认",
    payload: { kind: "confirmation_request", tool: "submit_return", parameters, fields: [] },
    createdAt: "2026-12-15T10:00:00.000Z",
  };
}

function toolStep(id: number, tool: string, args: unknown): TimelineEvent {
  return {
    id,
    at: "2026-12-15T10:00:00.000Z",
    kind: "tool_step",
    turn: 1,
    seq: id,
    status: "ok",
    attempt: 1,
    tool,
    arguments: JSON.stringify(args),
    output: {},
  };
}

test("the order line the customer is asked to confirm is offered for another party's application, without typing ids", () => {
  expect(orderLinesOf([confirmationRequest(3, returnRequest)], [])).toEqual([
    { orderId: "O1", lineId: "L1", quantity: 1 },
  ]);
});

test("before any confirmation, the order lines come from tool calls that name one; an order lookup alone names none", () => {
  const events = [
    toolStep(1, "query_order", { orderId: "O1" }),
    toolStep(2, "submit_return", { ...returnRequest, lineId: "L2", quantity: 2 }),
  ];

  expect(orderLinesOf([], events)).toEqual([{ orderId: "O1", lineId: "L2", quantity: 2 }]);
});

test("a line seen in several places is offered once, with the quantity it was last asked for", () => {
  const messages = [
    confirmationRequest(3, returnRequest),
    confirmationRequest(7, { ...returnRequest, quantity: 2 }),
  ];
  const events = [toolStep(1, "submit_return", returnRequest)];

  expect(orderLinesOf(messages, events)).toEqual([{ orderId: "O1", lineId: "L1", quantity: 2 }]);
});

test("a fault point planned before is reported as already triggered", () => {
  const refusal = demoRefusalOf(
    new TaskApiError(409, "FAULT_ALREADY_PLANNED", "after_prepared is already planned"),
  );

  expect(refusal).toEqual({ kind: "already_planned" });
});

test("a task outside any run sends the presenter to pnpm demo:prepare", () => {
  const refusal = demoRefusalOf(
    new TaskApiError(409, "TASK_HAS_NO_RUN", "Demo controls act on a task of a run"),
  );

  expect(refusal.kind).toBe("notice");
  expect(refusal.kind === "notice" && refusal.message).toContain("pnpm demo:prepare");
});

test("any other refusal shows what the API said", () => {
  const refusal = demoRefusalOf(
    new TaskApiError(400, "INVALID_REQUEST", "endpoint: Invalid option: expected one of"),
  );

  expect(refusal).toEqual({
    kind: "notice",
    message: "INVALID_REQUEST：endpoint: Invalid option: expected one of",
  });
});
