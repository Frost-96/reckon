import { APIConnectionError } from "openai";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  type Arm,
  arms,
  createExecutor,
  createScriptedModel,
  type ExecutionDb,
  type ExecutorOptions,
  getHandoff,
  getTask,
  listLeaseEvents,
  listUserVisibleMessages,
  type ModelRetryPolicyInput,
  readStepLog,
  type ScriptedStep,
} from "./index.ts";
import {
  type ExecutionTestDatabase,
  modelApiError,
  type RunSettingsInput,
  startExecutionTestDatabase,
  stockPackage,
  sweepUntilExpired,
  taskWithMessage,
} from "./testing.ts";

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

const quickRetries: ModelRetryPolicyInput = {
  maxAttempts: 3,
  initialBackoffMs: 10,
  chunkGapTimeoutMs: 1000,
};

function task(settings: RunSettingsInput) {
  return taskWithMessage(db, "SKU-1 还有货吗？", {
    modelRetryPolicy: quickRetries,
    ...settings,
  });
}

function executor(script: ScriptedStep[], options: Partial<ExecutorOptions> = {}) {
  const model = createScriptedModel(script);
  return {
    model,
    executor: createExecutor({ db, owner: "executor-1", businessPackage, model, ...options }),
  };
}

function always(error: () => unknown, times = 10): ScriptedStep[] {
  return Array.from({ length: times }, () => () => {
    throw error();
  });
}

const quotaExhausted = () => modelApiError(429, "insufficient_quota");
const serviceUnavailable = () => modelApiError(503, "ServiceUnavailable");

async function leaseEventKinds(taskId: string): Promise<string[]> {
  return (await listLeaseEvents(db, taskId)).map((event) => event.kind);
}

test.each(arms)(
  "in %s, a model that keeps answering 429 insufficient_quota is called once and the task is handed off as rejected, without its lease running out",
  async (arm: Arm) => {
    const taskId = await task({ arm });
    const { model, executor: first } = executor(always(quotaExhausted));

    expect(await first.runOnce()).toEqual({ taskId, result: "handed_off" });

    expect(model.requests).toHaveLength(1);
    expect(await getTask(db, taskId)).toMatchObject({
      state: "HANDED_OFF",
      handoffReason: "MODEL_REQUEST_REJECTED",
    });
    const handoff = await getHandoff(db, taskId);
    expect(handoff?.info).toMatchObject({
      reason: "MODEL_REQUEST_REJECTED",
      trigger: null,
      modelApiError: { status: 429, code: "insufficient_quota", attempts: 1 },
    });
    expect(handoff?.summary).toContain("转人工原因：MODEL_REQUEST_REJECTED（模型服务拒绝了请求）");
    expect(handoff?.summary).toContain(
      "模型接口错误：HTTP 429，错误码 insufficient_quota，已尝试 1 次",
    );
    expect(await readStepLog(db, taskId)).toEqual([]);
    expect(await listUserVisibleMessages(db, taskId)).toMatchObject([{ role: "customer" }]);
    expect(await leaseEventKinds(taskId)).toEqual(["claimed"]);

    const peer = executor(always(quotaExhausted), { owner: "executor-2" });
    expect(await peer.executor.runOnce()).toBeUndefined();
    expect(peer.model.requests).toHaveLength(0);
  },
);

test.each(arms)(
  "in %s, a model that keeps answering 503 is called the configured number of times and the task is handed off as unavailable, without its lease running out",
  async (arm: Arm) => {
    const taskId = await task({ arm });
    const { model, executor: first } = executor(always(serviceUnavailable));

    expect(await first.runOnce()).toEqual({ taskId, result: "handed_off" });

    expect(model.requests).toHaveLength(3);
    expect(await getTask(db, taskId)).toMatchObject({
      state: "HANDED_OFF",
      handoffReason: "MODEL_SERVICE_UNAVAILABLE",
    });
    const handoff = await getHandoff(db, taskId);
    expect(handoff?.info.modelApiError).toEqual({
      status: 503,
      code: "ServiceUnavailable",
      attempts: 3,
    });
    expect(handoff?.summary).toContain(
      "转人工原因：MODEL_SERVICE_UNAVAILABLE（模型服务持续不可用，重试已用尽）",
    );
    expect(await leaseEventKinds(taskId)).toEqual(["claimed"]);
  },
);

test.each(arms)(
  "in %s, a model that fails twice with transient errors and then answers finishes the task as usual",
  async (arm: Arm) => {
    const taskId = await task({ arm });
    const { model, executor: first } = executor([
      () => {
        throw new APIConnectionError({ message: "fetch failed" });
      },
      () => {
        throw modelApiError(429, "Throttling.RateQuota");
      },
      { content: "SKU-1 还有 3 件。" },
    ]);

    expect(await first.runOnce()).toEqual({ taskId, result: "waiting_user" });

    expect(model.requests).toHaveLength(3);
    expect(await getTask(db, taskId)).toMatchObject({ state: "WAITING_USER", handoffReason: null });
    expect(await listUserVisibleMessages(db, taskId)).toMatchObject([
      { role: "customer" },
      { role: "agent", content: "SKU-1 还有 3 件。" },
    ]);
    expect(await readStepLog(db, taskId)).toMatchObject([{ kind: "model", attempt: 1 }]);
    expect(await leaseEventKinds(taskId)).toEqual(["claimed"]);
  },
);

test("the connection error of a failed model call carries no status and no code into the handoff", async () => {
  const taskId = await task({ modelRetryPolicy: { ...quickRetries, maxAttempts: 2 } });
  const { executor: first } = executor(
    always(() => new APIConnectionError({ message: "fetch failed" })),
  );

  expect(await first.runOnce()).toEqual({ taskId, result: "handed_off" });

  const handoff = await getHandoff(db, taskId);
  expect(handoff?.info.modelApiError).toEqual({ attempts: 2 });
  expect(handoff?.summary).toContain("模型接口错误：已尝试 2 次");
});

function untilAborted(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

const waitsForAbort: ScriptedStep = (_request, { signal }) => untilAborted(signal);

test("a try that sends no chunk for the chunk gap timeout times out and is retried", async () => {
  const taskId = await task({
    modelRetryPolicy: { ...quickRetries, chunkGapTimeoutMs: 100 },
  });
  const { model, executor: first } = executor([waitsForAbort, { content: "有货。" }]);

  expect(await first.runOnce()).toEqual({ taskId, result: "waiting_user" });

  expect(model.requests).toHaveLength(2);
  expect(await listUserVisibleMessages(db, taskId)).toMatchObject([
    { role: "customer" },
    { role: "agent", content: "有货。" },
  ]);
});

test("a stream that keeps sending chunks is not timed out, however long it runs in total", async () => {
  const taskId = await task({
    modelRetryPolicy: { ...quickRetries, chunkGapTimeoutMs: 150 },
  });
  const slow: ScriptedStep = async (_request, { onChunk }) => {
    for (let k = 0; k < 6; k += 1) {
      await new Promise((resolve) => setTimeout(resolve, 60));
      onChunk?.();
    }
    return { content: "慢慢说完了。" };
  };
  const { model, executor: first } = executor([slow]);

  expect(await first.runOnce()).toEqual({ taskId, result: "waiting_user" });

  expect(model.requests).toHaveLength(1);
});

test("a try that stops sending chunks midway times out and is retried, and only the retried reply is written", async () => {
  const taskId = await task({
    modelRetryPolicy: { ...quickRetries, chunkGapTimeoutMs: 100 },
  });
  const stalls: ScriptedStep = async (_request, options) => {
    await options.onTextDelta?.("SKU-1");
    options.onChunk?.();
    return untilAborted(options.signal);
  };
  const { model, executor: first } = executor([stalls, { content: "SKU-1 有货。" }]);

  expect(await first.runOnce()).toEqual({ taskId, result: "waiting_user" });

  expect(model.requests).toHaveLength(2);
  expect(await readStepLog(db, taskId)).toMatchObject([
    { kind: "model", output: { content: "SKU-1 有货。" } },
  ]);
});

test("a 429 throttle waits as long as its Retry-After when that is shorter than the backoff", async () => {
  const taskId = await task({
    modelRetryPolicy: { ...quickRetries, initialBackoffMs: 20_000 },
  });
  const { model, executor: first } = executor([
    () => {
      throw modelApiError(429, "Throttling", { "retry-after": "0" });
    },
    { content: "有货。" },
  ]);
  const startedAt = Date.now();

  expect(await first.runOnce()).toEqual({ taskId, result: "waiting_user" });

  expect(Date.now() - startedAt).toBeLessThan(5000);
  expect(model.requests).toHaveLength(2);
});

test("a Retry-After longer than the backoff is cut to the backoff", async () => {
  const taskId = await task({
    modelRetryPolicy: { ...quickRetries, initialBackoffMs: 50 },
  });
  const { model, executor: first } = executor([
    () => {
      throw modelApiError(429, "Throttling", { "retry-after": "3600" });
    },
    { content: "有货。" },
  ]);
  const startedAt = Date.now();

  expect(await first.runOnce()).toEqual({ taskId, result: "waiting_user" });

  expect(Date.now() - startedAt).toBeLessThan(5000);
  expect(model.requests).toHaveLength(2);
});

test("an error of the executor's own code is not taken for a model API error and still escapes the turn", async () => {
  const taskId = await task({});
  const { model, executor: first } = executor([
    () => {
      throw new Error("executor dropped");
    },
  ]);

  await expect(first.runOnce()).rejects.toThrow("executor dropped");

  expect(model.requests).toHaveLength(1);
  expect(await getTask(db, taskId)).toMatchObject({ state: "RUNNING" });
});

test("a lease lost while backing off stops the retries at once", async () => {
  const taskId = await task({
    modelRetryPolicy: { ...quickRetries, initialBackoffMs: 60_000 },
  });
  let failed!: () => void;
  const firstFailure = new Promise<void>((resolve) => {
    failed = resolve;
  });
  const { model, executor: first } = executor(
    [
      () => {
        failed();
        throw serviceUnavailable();
      },
      { content: "never asked" },
    ],
    { leaseSeconds: 0.5, heartbeatIntervalMs: 1500 },
  );
  const startedAt = Date.now();

  const turn = first.runOnce();
  await firstFailure;
  await sweepUntilExpired(db, taskId);

  expect(await turn).toEqual({ taskId, result: "lease_lost" });
  expect(Date.now() - startedAt).toBeLessThan(10_000);
  expect(model.requests).toHaveLength(1);
  expect(await getHandoff(db, taskId)).toBeUndefined();
});
