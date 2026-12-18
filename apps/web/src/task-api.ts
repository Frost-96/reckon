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
      fields?: ConfirmationField[];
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

export interface HandoffInfo {
  reason: string;
  detail?: ToolError;
  trigger: string | null;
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
  retry: number;
  index: number;
  text: string;
}

export class TaskApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;

  constructor(status: number, code: string | undefined, message: string) {
    super(message);
    this.name = "TaskApiError";
    this.status = status;
    this.code = code;
  }
}

async function errorOf(response: Response): Promise<TaskApiError> {
  const body: unknown = await response.json().catch(() => undefined);
  const error =
    typeof body === "object" && body !== null && "error" in body ? body.error : undefined;
  const code =
    typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
      ? error.code
      : undefined;
  const message =
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string"
      ? error.message
      : `${response.url} answered ${response.status}`;
  return new TaskApiError(response.status, code, message);
}

export async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  if (!response.ok) {
    throw await errorOf(response);
  }
  if (response.status === 204) {
    return undefined as T;
  }
  return (await response.json()) as T;
}

export function taskPath(taskId: string, ...rest: string[]): string {
  return ["/tasks", encodeURIComponent(taskId), ...rest].join("/");
}

export function fetchTask(taskId: string): Promise<Task> {
  return call(taskPath(taskId));
}

export function fetchMessages(taskId: string): Promise<Message[]> {
  return call(taskPath(taskId, "messages"));
}

export function fetchTimeline(taskId: string): Promise<TimelineEvent[]> {
  return call(taskPath(taskId, "timeline"));
}

export interface CustomerMessage {
  content: string;
  confirms?: number;
}

export function postCustomerMessage(taskId: string, message: CustomerMessage): Promise<unknown> {
  return call(taskPath(taskId, "messages"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(message),
  });
}

export function taskEventsUrl(taskId: string): string {
  return taskPath(taskId, "events");
}
