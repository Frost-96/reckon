import {
  ConfirmationNotPendingError,
  closeTask,
  createTask,
  type ExecutionDb,
  getHandoff,
  getTask,
  listTimeline,
  listUserVisibleMessages,
  postCustomerMessage,
  RunNotFoundError,
  type Task,
  TaskNotFoundError,
  TaskNotWaitingForCustomerError,
  type TimelineEvent,
  type UserVisibleMessage,
} from "@reckon/kernel";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type * as wire from "./task-wire.ts";

export class ApiError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function parseRequest<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new ApiError(400, "INVALID_REQUEST", result.error.message);
  }
  return result.data;
}

export function taskNotFound(): never {
  throw new ApiError(404, "TASK_NOT_FOUND", "No such task");
}

const taskParams = z.object({ taskId: z.string() });
const createTaskBody = z
  .object({
    customerId: z.string().min(1),
    runId: z.uuid().optional(),
  })
  .strict();
const customerMessageBody = z
  .object({
    content: z.string().min(1),
    confirms: z.int().positive().optional(),
  })
  .strict();

export function taskIdOf(params: unknown): string {
  const { taskId } = parseRequest(taskParams, params);
  return z.uuid().safeParse(taskId).success ? taskId : taskNotFound();
}

export function taskView(task: Task) {
  return {
    id: task.id,
    customerId: task.customerId,
    runId: task.runId,
    state: task.state,
    turn: task.turn,
  };
}

export function messageView({ turn, seq, role, content, payload, createdAt }: UserVisibleMessage) {
  return { turn, seq, role, content, payload, createdAt: createdAt.toISOString() };
}

export function timelineView({ taskId: _, at, ...event }: TimelineEvent) {
  return { ...event, at: at.toISOString() };
}

function refusal(error: unknown): never {
  if (error instanceof TaskNotFoundError) {
    taskNotFound();
  }
  if (error instanceof TaskNotWaitingForCustomerError) {
    throw new ApiError(409, "TASK_NOT_WAITING_FOR_CUSTOMER", error.message);
  }
  if (error instanceof ConfirmationNotPendingError) {
    throw new ApiError(409, "CONFIRMATION_NOT_PENDING", error.message);
  }
  throw error;
}

export function registerTaskRoutes(app: FastifyInstance, db: ExecutionDb): void {
  app.post<{ Reply: wire.Task }>("/tasks", async (request, reply) => {
    const { customerId, runId } = parseRequest(createTaskBody, request.body);
    try {
      const task = await createTask(db, { customerId, ...(runId === undefined ? {} : { runId }) });
      return reply.code(201).send(taskView(task));
    } catch (error) {
      if (error instanceof RunNotFoundError) {
        throw new ApiError(422, "RUN_NOT_FOUND", error.message);
      }
      throw error;
    }
  });

  app.get<{ Reply: wire.Task }>("/tasks/:taskId", async (request) => {
    const task = await getTask(db, taskIdOf(request.params));
    return task === undefined ? taskNotFound() : taskView(task);
  });

  app.post<{ Reply: wire.PostedMessage }>("/tasks/:taskId/messages", async (request, reply) => {
    const { content, confirms } = parseRequest(customerMessageBody, request.body);
    const taskId = taskIdOf(request.params);
    try {
      const options = confirms === undefined ? {} : { confirms };
      return reply.code(202).send(await postCustomerMessage(db, taskId, content, options));
    } catch (error) {
      refusal(error);
    }
  });

  app.post<{ Reply: wire.Task }>("/tasks/:taskId/close", async (request) => {
    const taskId = taskIdOf(request.params);
    try {
      return taskView(await closeTask(db, taskId));
    } catch (error) {
      refusal(error);
    }
  });

  app.get("/tasks/:taskId/handoff", async (request) => {
    const taskId = taskIdOf(request.params);
    if ((await getTask(db, taskId)) === undefined) {
      taskNotFound();
    }
    const handoff = await getHandoff(db, taskId);
    if (handoff === undefined) {
      throw new ApiError(404, "HANDOFF_NOT_FOUND", "The task has not been handed off");
    }
    const { info, summary, createdAt } = handoff;
    return { info, summary, createdAt: createdAt.toISOString() };
  });

  app.get<{ Reply: wire.Message[] }>("/tasks/:taskId/messages", async (request) => {
    const taskId = taskIdOf(request.params);
    if ((await getTask(db, taskId)) === undefined) {
      taskNotFound();
    }
    return (await listUserVisibleMessages(db, taskId)).map(messageView);
  });

  app.get<{ Reply: wire.TimelineEvent[] }>("/tasks/:taskId/timeline", async (request) => {
    const taskId = taskIdOf(request.params);
    if ((await getTask(db, taskId)) === undefined) {
      taskNotFound();
    }
    return (await listTimeline(db, taskId)).map(timelineView);
  });
}
