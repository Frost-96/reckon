export type TaskState =
  | "READY"
  | "RUNNING"
  | "WAITING_USER"
  | "WAITING_EXTERNAL"
  | "HANDED_OFF"
  | "CLOSED";

export interface Task {
  id: string;
  customerId: string;
  runId: string | null;
  state: TaskState;
  turn: number;
}

export interface ConfirmationField {
  label: string;
  value: string;
}

export type MessagePayload =
  | { kind: "question"; slot: string; options?: string[] }
  | {
      kind: "confirmation_request";
      tool: string;
      parameters: unknown;
      fields: ConfirmationField[];
    }
  | { kind: "confirmation"; seq: number; tool: string; parameters: unknown }
  | { kind: "waiting_external" };

export interface Message {
  turn: number;
  seq: number;
  role: "customer" | "agent";
  content: string;
  payload: MessagePayload | null;
  createdAt: string;
}

export interface PostedMessage {
  turn: number;
}

export type WriteIntentState =
  | "PREPARED"
  | "SENT"
  | "CONFIRMED"
  | "UNKNOWN"
  | "VERIFIED_DONE"
  | "VERIFIED_ABSENT"
  | "REJECTED"
  | "HANDOFF"
  | "CANCELLED";

export type LeaseEventKind = "claimed" | "expired" | "rebuilt" | "resumed" | "fenced";

export type DispositionKind = "continue" | "reconfirm" | "stop" | "handoff";

export interface ToolError {
  code: string;
  message: string;
  operation?: string;
}

export interface ModelToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface RecheckedRead {
  seq: number;
  tool: string;
  changed: boolean;
}

export interface ReadChange {
  tool: string;
  parameters: unknown;
  before: unknown;
  after: unknown;
}

export interface WriteIntentView {
  tool: string;
  operation: string;
  operationId: string;
  state: WriteIntentState;
  parameters: unknown;
  result: unknown;
  error: ToolError | null;
  verification: "done" | "absent" | "inconclusive" | null;
  tookEffect: boolean | null;
}

export interface HandoffInfo {
  reason: string;
  detail?: ToolError;
  trigger: string | null;
  modelOutput?: { finishReason: string; model?: { requested: string; served: string } };
  customerRequest: {
    messages: string[];
    confirmed: { tool: string; parameters: unknown } | null;
  };
  writeIntents: readonly WriteIntentView[];
  lastAgentMessage: string | null;
  nextStep: string;
}

interface StepEntry {
  seq: number;
  turn: number;
  status: "ok" | "error";
  attempt: number;
}

export type TimelineEntry =
  | (StepEntry & { kind: "model_step"; content: string | null; toolCalls: ModelToolCall[] })
  | (StepEntry & { kind: "tool_step"; tool: string; arguments: string; output: unknown })
  | {
      kind: "write_intent";
      turn: number;
      operationId: string;
      tool: string;
      operation: string;
      from: WriteIntentState | null;
      to: WriteIntentState;
      parameters: unknown;
      deadline: string | null;
      result: unknown;
      error: ToolError | null;
    }
  | { kind: "lease"; turn: number; version: number; event: LeaseEventKind; owner: string }
  | {
      kind: "recheck";
      version: number;
      turn: number;
      afterSeq: number;
      reads: RecheckedRead[];
      changes: ReadChange[];
      disposition: DispositionKind;
      reason: ToolError | null;
    }
  | { kind: "handoff"; turn: number; info: HandoffInfo; summary: string };

export type TimelineEvent = TimelineEntry & { id: number; at: string };

export interface DraftDelta {
  turn: number;
  stepSeq: number;
  attempt: number;
  index: number;
  text: string;
}

export type TaskEvent =
  | { event: "draft"; data: DraftDelta }
  | { event: "message"; data: Message }
  | { event: "timeline"; data: TimelineEvent };
