import {
  createExecutor,
  createRun,
  createTask,
  type ExecutionDb,
  type ExecutorOptions,
  modelOfRun,
  pinnedModel,
  postCustomerMessage,
  replayFetch,
} from "@reckon/kernel";
import {
  type ExecutionTestDatabase,
  startExecutionTestDatabase,
  stockPackage,
  sweepUntilExpired,
} from "@reckon/kernel/testing";
import { startLogicalClock } from "@reckon/shared";
import { afterAll, beforeAll, expect, test } from "vitest";
import { ConflictingRecordingError, exportRecording } from "./recording-file.ts";

let database: ExecutionTestDatabase;
let db: ExecutionDb;

beforeAll(async () => {
  database = await startExecutionTestDatabase();
  db = database.db;
});

afterAll(async () => {
  await database.close();
});

const { businessPackage } = stockPackage({ "SKU-1": 3 });
const businessStart = new Date("2026-12-01T08:00:00.000Z");

function replyChunks(text: string) {
  const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) => ({
    id: `chatcmpl-${text}`,
    object: "chat.completion.chunk",
    created: 1_781_000_000,
    model: pinnedModel,
    choices: [{ index: 0, delta, finish_reason: finishReason, logprobs: null }],
  });
  return [
    chunk({ role: "assistant", content: "" }),
    chunk({ content: text }),
    chunk({ content: "。" }),
    chunk({}, "stop"),
  ];
}

function providerAnswering(replies: ReturnType<typeof replyChunks>[]): typeof fetch {
  let served = 0;
  return (input, init) => {
    const chunks = replies[Math.min(served, replies.length - 1)] ?? [];
    served += 1;
    const request = JSON.parse(String(init?.body));
    return replayFetch({ model: pinnedModel, calls: [{ request, chunks }] }).fetch(input, init);
  };
}

async function realModelRun(customers: number): Promise<{ runId: string; taskIds: string[] }> {
  const run = await createRun(db, {
    scenario: "stock",
    config: { model: { kind: "real" }, clock: startLogicalClock(1, businessStart) },
  });
  const taskIds: string[] = [];
  for (let n = 0; n < customers; n += 1) {
    const task = await createTask(db, { customerId: "C1", runId: run.id });
    await postCustomerMessage(db, task.id, "SKU-1 还有货吗？");
    taskIds.push(task.id);
  }
  return { runId: run.id, taskIds };
}

function executor(provider: typeof fetch, options: Partial<ExecutorOptions> = {}) {
  return createExecutor({
    db,
    owner: "executor-1",
    businessPackage,
    model: modelOfRun(db, { apiKey: "test-key", fetch: provider }),
    ...options,
  });
}

test("of the attempts recorded for a request, the export keeps the one whose model step was written", async () => {
  const { runId, taskIds } = await realModelRun(1);
  const [taskId = ""] = taskIds;
  const provider = providerAnswering([replyChunks("第一次"), replyChunks("第二次")]);
  const crashed = executor(provider, {
    leaseSeconds: 0.5,
    onFaultPoint(point) {
      if (point.name === "mid_model_stream") {
        throw new Error("executor dropped mid-stream");
      }
    },
  });
  await expect(crashed.runOnce()).rejects.toThrow("executor dropped mid-stream");
  await sweepUntilExpired(db, taskId);
  await executor(provider, { owner: "executor-2" }).runOnce();

  const recording = await exportRecording(db, runId);

  expect(recording).toMatchObject({
    scenario: "stock",
    businessStart: businessStart.toISOString(),
    model: pinnedModel,
  });
  expect(recording.calls).toHaveLength(1);
  expect(recording.calls[0]?.chunks).toEqual(replyChunks("第二次"));
  expect(recording.calls[0]?.request).toMatchObject({ model: pinnedModel, temperature: 1 });
});

test("two written model steps for one request that answered alike are exported once", async () => {
  const { runId } = await realModelRun(2);
  const provider = providerAnswering([replyChunks("有货")]);
  await executor(provider).runOnce();
  await executor(provider).runOnce();

  const recording = await exportRecording(db, runId);

  expect(recording.calls).toHaveLength(1);
});

test("two written model steps for one request that answered differently cannot be exported", async () => {
  const { runId } = await realModelRun(2);
  const provider = providerAnswering([replyChunks("有货"), replyChunks("没货")]);
  await executor(provider).runOnce();
  await executor(provider).runOnce();

  await expect(exportRecording(db, runId)).rejects.toBeInstanceOf(ConflictingRecordingError);
});

test("a run that did not call a real model has nothing to export", async () => {
  const run = await createRun(db, {
    scenario: "stock",
    config: { model: { kind: "scripted", turns: [] } },
  });

  await expect(exportRecording(db, run.id)).rejects.toThrow(/did not call a real model/);
});
