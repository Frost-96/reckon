import { expect, test } from "vitest";
import type { Message } from "../task-api.ts";
import { mergeMessages } from "./messages.ts";

function message(turn: number, seq: number, content: string): Message {
  return {
    turn,
    seq,
    role: seq === 0 ? "customer" : "agent",
    content,
    payload: null,
    createdAt: "2026-12-14T00:00:00.000Z",
  };
}

test("a message pushed over the stream and listed again afterwards is kept once, in (turn, seq) order", () => {
  const pushed = [message(2, 0, "原因是不想要了"), message(1, 3, "请问退货的原因是什么？")];
  const listed = [
    message(1, 0, "我想退订单 O1 里的一个电水壶。"),
    message(1, 3, "请问退货的原因是什么？"),
    message(2, 0, "原因是不想要了"),
  ];

  expect(mergeMessages(pushed, listed).map(({ turn, seq }) => [turn, seq])).toEqual([
    [1, 0],
    [1, 3],
    [2, 0],
  ]);
});

test("a later seq in an earlier turn still sorts before the next turn", () => {
  const merged = mergeMessages([message(2, 0, "确认")], [message(1, 12, "请确认")]);

  expect(merged.map(({ content }) => content)).toEqual(["请确认", "确认"]);
});
