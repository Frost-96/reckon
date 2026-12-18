import type { DraftDelta, Message } from "../task-api.ts";

export interface Draft {
  turn: number;
  stepSeq: number;
  attempt: number;
  retry: number;
  text: string;
  nextIndex: number;
}

interface Position {
  turn: number;
  seq: number;
}

export interface DraftState {
  draft: Draft | null;
  written: Position | null;
}

export type DraftEvent =
  | { kind: "draft"; delta: DraftDelta }
  | { kind: "message"; message: Message };

export const noDraft: DraftState = { draft: null, written: null };

function compare(a: Position, b: Position): number {
  return a.turn - b.turn || a.seq - b.seq;
}

function stepOf(draft: Pick<Draft, "turn" | "stepSeq">): Position {
  return { turn: draft.turn, seq: draft.stepSeq };
}

function compareStreams(a: DraftDelta | Draft, b: DraftDelta | Draft): number {
  return a.turn - b.turn || a.attempt - b.attempt || a.stepSeq - b.stepSeq || a.retry - b.retry;
}

function startedBy(delta: DraftDelta): Draft {
  const { turn, stepSeq, attempt, retry, index, text } = delta;
  return { turn, stepSeq, attempt, retry, text, nextIndex: index + 1 };
}

function withDelta(state: DraftState, delta: DraftDelta): DraftState {
  if (state.written !== null && compare(stepOf(delta), state.written) <= 0) {
    return state;
  }
  const { draft } = state;
  if (draft === null) {
    return { ...state, draft: startedBy(delta) };
  }
  const order = compareStreams(delta, draft);
  if (order < 0 || (order === 0 && delta.index < draft.nextIndex)) {
    return state;
  }
  if (order > 0) {
    return { ...state, draft: startedBy(delta) };
  }
  return {
    ...state,
    draft: { ...draft, text: draft.text + delta.text, nextIndex: delta.index + 1 },
  };
}

function withMessage(state: DraftState, message: Message): DraftState {
  const position = { turn: message.turn, seq: message.seq };
  const written =
    state.written === null || compare(position, state.written) > 0 ? position : state.written;
  const { draft } = state;
  const superseded = draft !== null && compare(stepOf(draft), written) <= 0;
  return { draft: superseded ? null : draft, written };
}

export function foldDraft(state: DraftState, event: DraftEvent): DraftState {
  return event.kind === "draft" ? withDelta(state, event.delta) : withMessage(state, event.message);
}
