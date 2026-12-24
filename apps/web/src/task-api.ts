import type { Message, Task, TimelineEvent } from "@reckon/api/task-wire";

export type * from "@reckon/api/task-wire";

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
