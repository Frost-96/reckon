import { expect, test } from "vitest";
import type { DraftDelta, Message } from "../task-api.ts";
import { type DraftEvent, type DraftState, foldDraft, noDraft } from "./draft.ts";

function delta(fields: Partial<DraftDelta> & Pick<DraftDelta, "index" | "text">): DraftEvent {
  return { kind: "draft", delta: { turn: 1, stepSeq: 1, attempt: 1, retry: 0, ...fields } };
}

function persisted(turn: number, seq: number, content: string): DraftEvent {
  const message: Message = {
    turn,
    seq,
    role: "agent",
    content,
    payload: null,
    createdAt: "2026-12-14T00:00:00.000Z",
  };
  return { kind: "message", message };
}

function fold(events: DraftEvent[], from: DraftState = noDraft): DraftState {
  return events.reduce(foldDraft, from);
}

test("deltas of one step build up its draft as they arrive", () => {
  const state = fold([delta({ index: 0, text: "我先" }), delta({ index: 1, text: "查一下" })]);

  expect(state.draft).toMatchObject({ turn: 1, stepSeq: 1, text: "我先查一下" });
});

test("the draft of an intermediate step goes once a later message of its turn is written", () => {
  const state = fold([
    delta({ stepSeq: 1, index: 0, text: "我先查一下这笔订单。" }),
    persisted(1, 3, "请问退货的原因是什么？"),
  ]);

  expect(state.draft).toBeNull();
});

test("a new attempt's draft replaces the draft of the attempt before it", () => {
  const state = fold([
    delta({ attempt: 1, stepSeq: 4, index: 0, text: "已为您" }),
    delta({ attempt: 2, stepSeq: 4, index: 0, text: "已" }),
    delta({ attempt: 1, stepSeq: 4, index: 1, text: "提交" }),
  ]);

  expect(state.draft).toMatchObject({ attempt: 2, text: "已" });
});

test("a later step's draft replaces the draft of the step before it", () => {
  const state = fold([
    delta({ stepSeq: 1, index: 0, text: "我先查一下这笔订单。" }),
    delta({ stepSeq: 2, index: 0, text: "查到了" }),
  ]);

  expect(state.draft).toMatchObject({ stepSeq: 2, text: "查到了" });
});

test("the written message replaces the draft of its own step, and a late delta of that step does not bring it back", () => {
  const state = fold([
    delta({ stepSeq: 5, index: 0, text: "已为您提交" }),
    persisted(1, 5, "已为您提交退货申请，并生成了寄回单。"),
    delta({ stepSeq: 5, index: 1, text: "退货申请" }),
  ]);

  expect(state.draft).toBeNull();
});

test("a message of an earlier step leaves the draft of a later step", () => {
  const state = fold([delta({ stepSeq: 6, index: 0, text: "正在" }), persisted(1, 0, "你好")]);

  expect(state.draft).toMatchObject({ stepSeq: 6, text: "正在" });
});

test("a retried model call's draft replaces the draft of the try whose stream broke, instead of being appended to it", () => {
  const state = fold([
    delta({ retry: 0, index: 0, text: "您好，" }),
    delta({ retry: 0, index: 1, text: "请问" }),
    delta({ retry: 1, index: 0, text: "您好，请" }),
    delta({ retry: 1, index: 1, text: "问是哪一笔订单？" }),
    delta({ retry: 0, index: 2, text: "是" }),
  ]);

  expect(state.draft).toMatchObject({ retry: 1, text: "您好，请问是哪一笔订单？" });
});
