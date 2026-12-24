import type { Message, PostedMessage, Task, TimelineEvent } from "@reckon/api/task-wire";

async function call(
  baseUrl: string,
  method: "GET" | "POST" | "PATCH",
  path: string,
  expectedStatus: number,
  body?: unknown,
): Promise<unknown> {
  const response = await fetch(new URL(path, baseUrl), {
    method,
    ...(body === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (response.status !== expectedStatus) {
    throw new Error(`${method} ${path} answered ${response.status}: ${text}`);
  }
  return text === "" ? undefined : JSON.parse(text);
}

export interface TaskApi {
  createTask(input: { customerId: string; runId: string }): Promise<Task>;
  getTask(taskId: string): Promise<Task>;
  postMessage(taskId: string, content: string, confirms?: number): Promise<PostedMessage>;
  listMessages(taskId: string): Promise<Message[]>;
  listTimeline(taskId: string): Promise<TimelineEvent[]>;
  closeTask(taskId: string): Promise<Task>;
}

export function taskApi(baseUrl: string): TaskApi {
  return {
    createTask: async (input) => (await call(baseUrl, "POST", "/tasks", 201, input)) as Task,
    getTask: async (taskId) => (await call(baseUrl, "GET", `/tasks/${taskId}`, 200)) as Task,
    postMessage: async (taskId, content, confirms) =>
      (await call(baseUrl, "POST", `/tasks/${taskId}/messages`, 202, {
        content,
        ...(confirms === undefined ? {} : { confirms }),
      })) as PostedMessage,
    listMessages: async (taskId) =>
      (await call(baseUrl, "GET", `/tasks/${taskId}/messages`, 200)) as Message[],
    listTimeline: async (taskId) =>
      (await call(baseUrl, "GET", `/tasks/${taskId}/timeline`, 200)) as TimelineEvent[],
    closeTask: async (taskId) =>
      (await call(baseUrl, "POST", `/tasks/${taskId}/close`, 200)) as Task,
  };
}

export async function resetBusinessMock(
  baseUrl: string,
  input: { seed: string; fixture: unknown },
): Promise<void> {
  await call(baseUrl, "POST", "/admin/reset", 204, input);
}

export async function configureBusinessMock(baseUrl: string, patch: unknown): Promise<unknown> {
  return call(baseUrl, "PATCH", "/admin/config", 200, patch);
}

export async function changeBusinessMock(baseUrl: string, input: unknown): Promise<void> {
  await call(baseUrl, "POST", "/admin/business-changes", 204, input);
}

export async function readBusinessMockConfig(baseUrl: string): Promise<unknown> {
  return call(baseUrl, "GET", "/admin/config", 200);
}

export async function readHeldWrites(baseUrl: string): Promise<unknown> {
  return call(baseUrl, "GET", "/admin/held-writes", 200);
}

export async function readWriteRequests(baseUrl: string): Promise<unknown> {
  return call(baseUrl, "GET", "/admin/write-requests", 200);
}
