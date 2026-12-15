import {
  type ExecutionDb,
  FaultAlreadyPlannedError,
  faultEffects,
  faultPointNames,
  getTask,
  listWriteIntents,
  markDemoRun,
  planDemoFault,
  plannedFaultSchema,
} from "@reckon/kernel";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { judgeWriteIntents } from "./business.ts";
import { ApiError, parseRequest, taskIdOf, taskNotFound } from "./tasks.ts";

export interface DemoControlOptions {
  businessMockUrl: string;
}

const droppedWriteResponseBody = z.object({ endpoint: z.string().min(1) }).strict();
const businessChangesBody = z.object({ changes: z.array(z.unknown()).min(1) }).strict();
const mockConfigView = z.object({ dropConnectionAfterCommit: z.array(z.string()) }).loose();
const mockRefusal = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
const aftersalesRecords = z.array(
  z.looseObject({
    clientRef: z.string().nullable(),
    returnShipment: z.looseObject({ clientRef: z.string() }).nullable(),
  }),
);

async function taskWithRun(db: ExecutionDb, params: unknown) {
  const task = await getTask(db, taskIdOf(params));
  if (task === undefined) {
    taskNotFound();
  }
  const { runId } = task;
  if (runId === null) {
    throw new ApiError(409, "TASK_HAS_NO_RUN", "Demo controls act on a task of a run");
  }
  return { ...task, runId };
}

async function runOfTask(db: ExecutionDb, params: unknown): Promise<string> {
  return (await taskWithRun(db, params)).runId;
}

function businessMockAdmin(baseUrl: string) {
  return async (method: "GET" | "POST" | "PATCH", path: string, body?: unknown) => {
    let response: Response;
    try {
      response = await fetch(new URL(path, baseUrl), {
        method,
        ...(body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new ApiError(502, "BUSINESS_MOCK_UNREACHABLE", String(error));
    }
    const text = await response.text();
    const json: unknown = text === "" ? undefined : JSON.parse(text);
    if (!response.ok) {
      const refusal = mockRefusal.safeParse(json);
      throw refusal.success
        ? new ApiError(response.status, refusal.data.error.code, refusal.data.error.message)
        : new ApiError(
            502,
            "BUSINESS_MOCK_FAILED",
            `${method} ${path} answered ${response.status}`,
          );
    }
    return json;
  };
}

export function registerDemoRoutes(
  app: FastifyInstance,
  db: ExecutionDb,
  { businessMockUrl }: DemoControlOptions,
): void {
  const admin = businessMockAdmin(businessMockUrl);

  app.get("/demo", async () => ({ faultPoints: faultPointNames, faultEffects }));

  app.get("/demo/tasks/:taskId/business", async (request) => {
    const { id, customerId } = await taskWithRun(db, request.params);
    const intents = await listWriteIntents(db, id);
    const records = aftersalesRecords.parse(
      await admin("GET", `/admin/customers/${encodeURIComponent(customerId)}/aftersales`),
    );
    const ownRefs = new Set(intents.map(({ operationId }) => operationId));
    const isOwn = (clientRef: string | null) => clientRef !== null && ownRefs.has(clientRef);
    return {
      customerId,
      aftersales: records.map((record) => ({
        ...record,
        own: isOwn(record.clientRef),
        returnShipment:
          record.returnShipment === null
            ? null
            : { ...record.returnShipment, own: isOwn(record.returnShipment.clientRef) },
      })),
      intents: judgeWriteIntents(intents, records),
    };
  });

  app.post("/demo/tasks/:taskId/faults", async (request, reply) => {
    const fault = parseRequest(plannedFaultSchema, request.body);
    const runId = await runOfTask(db, request.params);
    try {
      return reply.code(201).send({ faultPlan: await planDemoFault(db, runId, fault) });
    } catch (error) {
      if (error instanceof FaultAlreadyPlannedError) {
        throw new ApiError(409, "FAULT_ALREADY_PLANNED", error.message);
      }
      throw error;
    }
  });

  app.post("/demo/tasks/:taskId/dropped-write-responses", async (request, reply) => {
    const { endpoint } = parseRequest(droppedWriteResponseBody, request.body);
    await markDemoRun(db, await runOfTask(db, request.params));
    const { dropConnectionAfterCommit } = mockConfigView.parse(await admin("GET", "/admin/config"));
    await admin("PATCH", "/admin/config", {
      dropConnectionAfterCommit: [...dropConnectionAfterCommit, endpoint],
    });
    return reply.code(204).send();
  });

  app.post("/demo/tasks/:taskId/business-changes", async (request, reply) => {
    const body = parseRequest(businessChangesBody, request.body);
    await markDemoRun(db, await runOfTask(db, request.params));
    await admin("POST", "/admin/business-changes", body);
    return reply.code(204).send();
  });
}
