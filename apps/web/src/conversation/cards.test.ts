import { expect, test } from "vitest";
import type { Message, MessagePayload } from "../task-api.ts";
import { confirmationCardStates } from "./cards.ts";

function message(turn: number, seq: number, payload: MessagePayload | null): Message {
  return {
    turn,
    seq,
    role: seq === 0 ? "customer" : "agent",
    content: "",
    payload,
    createdAt: "2026-12-14T00:00:00.000Z",
  };
}

const oneKettle = { orderId: "O1", lineId: "L1", quantity: 1 };
const twoKettles = { orderId: "O1", lineId: "L1", quantity: 2 };

function request(turn: number, seq: number, parameters: unknown): Message {
  return message(turn, seq, {
    kind: "confirmation_request",
    tool: "submit_return",
    parameters,
    fields: [],
  });
}

function confirmation(turn: number, confirms: number, parameters: unknown): Message {
  return message(turn, 0, {
    kind: "confirmation",
    seq: confirms,
    tool: "submit_return",
    parameters,
  });
}

test("the latest request nobody has confirmed is pending", () => {
  const states = confirmationCardStates([message(1, 0, null), request(1, 3, oneKettle)]);

  expect(states).toEqual(new Map([[3, "pending"]]));
});

test("a newer request supersedes the one before it", () => {
  const states = confirmationCardStates([
    request(1, 3, oneKettle),
    message(2, 0, null),
    request(2, 5, twoKettles),
  ]);

  expect(states).toEqual(
    new Map([
      [3, "superseded"],
      [5, "pending"],
    ]),
  );
});

test("a customer message that confirms a request makes its card confirmed, even after a newer request", () => {
  const states = confirmationCardStates([
    request(1, 3, oneKettle),
    confirmation(2, 3, oneKettle),
    request(2, 6, twoKettles),
  ]);

  expect(states).toEqual(
    new Map([
      [3, "confirmed"],
      [6, "pending"],
    ]),
  );
});
