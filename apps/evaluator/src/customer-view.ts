import type { MessageView, TimelineView } from "./http.ts";

export interface DraftEvent {
  turn: number;
  stepSeq: number;
  attempt: number;
  index: number;
  text: string;
}

export type StreamEvent =
  | { event: "draft"; data: DraftEvent }
  | { event: "message"; data: MessageView }
  | { event: "timeline"; data: TimelineView };

export type DraftFate = "replaced" | "discarded" | "superseded" | "ignored" | "left";

export interface DraftRecord {
  turn: number;
  stepSeq: number;
  attempt: number;
  text: string;
  fate: DraftFate;
}

export interface CustomerView {
  messages: MessageView[];
  draft: DraftRecord | null;
  drafts: DraftRecord[];
}

export function viewOf(events: readonly StreamEvent[]): CustomerView {
  const messages = new Map<string, MessageView>();
  const drafts: DraftRecord[] = [];
  let draft: DraftRecord | null = null;
  let latestAttempt = 0;
  let writtenUpTo = 0;
  for (const { event, data } of events) {
    if (event === "timeline") {
      continue;
    }
    if (event === "message") {
      const key = `${data.turn}:${data.seq}`;
      if (!messages.has(key)) {
        messages.set(key, data);
      }
      if (data.role === "agent") {
        writtenUpTo = Math.max(writtenUpTo, data.seq);
        if (draft !== null && draft.stepSeq <= data.seq) {
          draft.fate = "replaced";
          draft = null;
        }
      }
      continue;
    }
    if (data.attempt < latestAttempt || data.stepSeq <= writtenUpTo) {
      const ignored = drafts.findLast(
        (record) =>
          record.fate === "ignored" &&
          record.stepSeq === data.stepSeq &&
          record.attempt === data.attempt,
      );
      if (ignored === undefined) {
        drafts.push({ ...pick(data), fate: "ignored" });
      } else {
        ignored.text += data.text;
      }
      continue;
    }
    latestAttempt = data.attempt;
    if (draft !== null && draft.stepSeq === data.stepSeq && draft.attempt === data.attempt) {
      draft.text += data.text;
      continue;
    }
    if (draft !== null) {
      draft.fate = data.attempt > draft.attempt ? "discarded" : "superseded";
    }
    draft = { ...pick(data), fate: "left" };
    drafts.push(draft);
  }
  const ordered = [...messages.values()].sort((a, b) => a.turn - b.turn || a.seq - b.seq);
  return { messages: ordered, draft, drafts };
}

function pick({ turn, stepSeq, attempt, text }: DraftEvent) {
  return { turn, stepSeq, attempt, text };
}
