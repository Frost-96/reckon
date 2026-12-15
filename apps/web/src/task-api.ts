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

export interface DraftDelta {
  turn: number;
  stepSeq: number;
  attempt: number;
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
  return new TaskApiError(response.status, code, `${response.url} answered ${response.status}`);
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  if (!response.ok) {
    throw await errorOf(response);
  }
  return (await response.json()) as T;
}

function taskPath(taskId: string, ...rest: string[]): string {
  return ["/tasks", encodeURIComponent(taskId), ...rest].join("/");
}

export function fetchTask(taskId: string): Promise<Task> {
  return call(taskPath(taskId));
}

export function fetchMessages(taskId: string): Promise<Message[]> {
  return call(taskPath(taskId, "messages"));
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
