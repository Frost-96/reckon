import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, expect, test } from "vitest";
import { z } from "zod";
import {
  type BusinessPackage,
  createExecutor,
  createScriptedModel,
  createTask,
  defineReadTool,
  type ExecutionDb,
  type ExecutorOptions,
  getHandoff,
  getTask,
  listRechecks,
  listUserVisibleMessages,
  postCustomerMessage,
  readStepLog,
  type ScriptedStep,
  wakeDueTasks,
} from "./index.ts";
import {
  type ExecutionTestDatabase,
  startExecutionTestDatabase,
  sweepUntilExpired,
} from "./testing.ts";

// Long unavailability (长时间不可用): once the retry policy runs out, the task waits for the
// business service without holding an executor, and the customer is told once.

let database: ExecutionTestDatabase;
let db: ExecutionDb;

beforeAll(async () => {
  database = await startExecutionTestDatabase();
  db = database.db;
});

afterAll(async () => {
  await database.close();
});

// A domain-neutral stock service that is down until the test brings it back; while down it still
// answers for the items in `alwaysUp`.
function stockService(alwaysUp: string[] = []) {
  const service = { up: false, lookups: 0 };
  const businessPackage: BusinessPackage = {
    systemPrompt: "You answer stock questions.",
    tools: [
      defineReadTool({
        kind: "read",
        name: "look_up_stock",
        description: "Current stock of one item",
        parameters: z.object({ sku: z.string() }),
        volatility: "volatile",
        async run({ sku }) {
          service.lookups += 1;
          return service.up || alwaysUp.includes(sku)
            ? { ok: true, value: { sku, units: 3 } }
            : { status: "unavailable", error: { code: "SERVICE_UNAVAILABLE", message: "later" } };
        },
      }),
    ],
  };
  return { service, businessPackage };
}

const quickRetries = {
  maxAttempts: 2,
  initialBackoffMs: 10,
  backoffMultiplier: 2,
  requestTimeoutMs: 100,
};

const lookUpA: ScriptedStep = { toolCalls: [{ name: "look_up_stock", arguments: { sku: "A" } }] };

async function taskAsking(): Promise<string> {
  const task = await createTask(db, { customerId: "C1" });
  await postCustomerMessage(db, task.id, "how many A are left?");
  return task.id;
}

function executorFor(
  businessPackage: BusinessPackage,
  script: ScriptedStep[],
  options: Partial<ExecutorOptions> = {},
) {
  const model = createScriptedModel(script);
  const executor = createExecutor({
    db,
    owner: "executor-1",
    businessPackage,
    model,
    retryPolicy: quickRetries,
    ...options,
  });
  return { executor, model };
}

test("a read still turned away after the last retry puts the task to wait for the business service, holding no executor, and tells the customer", async () => {
  const { businessPackage } = stockService();
  const taskId = await taskAsking();
  const { executor } = executorFor(businessPackage, [lookUpA, { content: "3 left." }]);

  const outcome = await executor.runOnce();

  expect(outcome).toEqual({ taskId, result: "waiting_external" });
  expect(await getTask(db, taskId)).toMatchObject({
    state: "WAITING_EXTERNAL",
    owner: null,
    leaseUntil: null,
  });
  const agentMessages = (await listUserVisibleMessages(db, taskId)).filter(
    (message) => message.role === "agent",
  );
  expect(agentMessages).toMatchObject([{ turn: 1, payload: { kind: "waiting_external" } }]);
  expect(agentMessages[0]?.content).toContain("正在等待外部服务恢复");
  // The call stays pending: nothing of it is logged.
  expect((await readStepLog(db, taskId)).map((step) => step.kind)).toEqual(["model"]);
});

// Business time here is the wall clock (no run): probes come after 50 ms, then 100, 200, ...
const quickProbes = {
  initialProbeDelayMs: 50,
  probeBackoffMultiplier: 2,
  maxProbeDelayMs: 1_000,
  maxWaitMs: 60_000,
};

async function nextProbeIn(taskId: string): Promise<number> {
  const task = await getTask(db, taskId);
  return (task?.nextProbeAt?.getTime() ?? Number.NaN) - Date.now();
}

test("the scheduler wakes a waiting task when its probe is due, probes back off, and once the service is back the turn goes on, the customer told of the wait only once", async () => {
  const { service, businessPackage } = stockService();
  const taskId = await taskAsking();
  const { executor, model } = executorFor(businessPackage, [lookUpA, { content: "3 left." }], {
    externalWait: quickProbes,
  });

  await executor.runOnce();
  const notYet = await wakeDueTasks(db);
  const firstDelay = await nextProbeIn(taskId);
  await sleep(firstDelay + 5);
  const woken = await wakeDueTasks(db);
  const stateWhenWoken = (await getTask(db, taskId))?.state;
  // Still down: the probe fails and the task waits again, twice as long.
  const secondProbe = await executor.runOnce();
  const secondDelay = await nextProbeIn(taskId);
  service.up = true;
  await sleep(secondDelay + 5);
  await wakeDueTasks(db);
  const thirdProbe = await executor.runOnce();

  expect(notYet).not.toContain(taskId);
  expect(firstDelay).toBeLessThanOrEqual(50);
  expect(woken).toContain(taskId);
  expect(stateWhenWoken).toBe("READY");
  expect(secondProbe?.result).toBe("waiting_external");
  expect(secondDelay).toBeGreaterThan(50);
  expect(secondDelay).toBeLessThanOrEqual(100);
  expect(thirdProbe?.result).toBe("waiting_user");
  expect(
    (await listUserVisibleMessages(db, taskId)).map(({ role, payload, content }) => [
      role,
      payload?.kind ?? content,
    ]),
  ).toEqual([
    ["customer", "how many A are left?"],
    ["agent", "waiting_external"],
    ["agent", "3 left."],
  ]);
  // The model never saw the wait: its context is what a run without the outage would give it.
  expect(model.requests).toHaveLength(2);
  expect(model.requests[1]?.messages.at(-1)).toMatchObject({
    role: "tool",
    content: '{"sku":"A","units":3}',
  });
  // Waiting over with the turn: the next one starts afresh.
  expect(await getTask(db, taskId)).toMatchObject({
    state: "WAITING_USER",
    externalWaitSince: null,
    externalWaits: 0,
  });
});

test("a task still unable to reach the service when its longest wait is up goes to a human, told why", async () => {
  const { businessPackage } = stockService();
  const taskId = await taskAsking();
  const { executor } = executorFor(businessPackage, [lookUpA, { content: "3 left." }], {
    externalWait: { ...quickProbes, maxWaitMs: 300 },
  });
  const start = Date.now();

  const results: unknown[] = [(await executor.runOnce())?.result];
  while (results.at(-1) === "waiting_external") {
    await sleep(Math.max(0, await nextProbeIn(taskId)) + 5);
    await wakeDueTasks(db);
    results.push((await executor.runOnce())?.result);
  }
  const handedOffAfter = Date.now() - start;

  // Probes 50, 100 and 200 ms apart would come at 50, 150 and 350: the last is held to 300,
  // where the wait is up.
  expect(results).toEqual([
    "waiting_external",
    "waiting_external",
    "waiting_external",
    "handed_off",
  ]);
  expect(handedOffAfter).toBeGreaterThanOrEqual(300);
  expect(await getTask(db, taskId)).toMatchObject({
    state: "HANDED_OFF",
    handoffReason: "EXTERNAL_WAIT_EXCEEDED",
  });
  expect((await getHandoff(db, taskId))?.info).toMatchObject({
    reason: "EXTERNAL_WAIT_EXCEEDED",
    trigger: "RETRIES_EXHAUSTED",
    lastAgentMessage: expect.stringContaining("正在等待外部服务恢复"),
  });
  const notices = (await listUserVisibleMessages(db, taskId)).filter(
    (message) => message.payload?.kind === "waiting_external",
  );
  expect(notices).toHaveLength(1);
});

test("a task coming back from the wait rechecks its volatile reads before going on", async () => {
  // B's lookup goes through; A's is turned away until the service is back.
  const { service, businessPackage } = stockService(["B"]);
  const taskId = await taskAsking();
  const lookUpB: ScriptedStep = {
    toolCalls: [{ name: "look_up_stock", arguments: { sku: "B" } }],
  };
  const { executor } = executorFor(businessPackage, [lookUpB, lookUpA, { content: "3 of each." }], {
    externalWait: quickProbes,
  });

  await executor.runOnce();
  const rechecksWhileWaiting = await listRechecks(db, taskId);
  service.up = true;
  await sleep(Math.max(0, await nextProbeIn(taskId)) + 5);
  await wakeDueTasks(db);
  const resumed = await executor.runOnce();

  expect(rechecksWhileWaiting).toEqual([]);
  expect(resumed?.result).toBe("waiting_user");
  expect(await listRechecks(db, taskId)).toMatchObject([
    { turn: 1, reads: [{ tool: "look_up_stock", changed: false }], disposition: "continue" },
  ]);
});

test("when the executor serving a probe dies, the next holder's recovery names the lease running out as its trigger, not the wait", async () => {
  // B's stock changes while the task waits, and the first recheck of it crashes its executor.
  const stock: Record<string, number> = { B: 3 };
  let bLookups = 0;
  let aUp = false;
  const businessPackage: BusinessPackage = {
    systemPrompt: "You answer stock questions.",
    tools: [
      defineReadTool({
        kind: "read",
        name: "look_up_stock",
        description: "Current stock of one item",
        parameters: z.object({ sku: z.string() }),
        volatility: "volatile",
        async run({ sku }) {
          if (sku === "A" && !aUp) {
            return { status: "unavailable", error: { code: "SERVICE_UNAVAILABLE", message: "x" } };
          }
          if (sku === "B" && ++bLookups === 2) {
            throw new Error("executor dropped during the probe");
          }
          return { ok: true, value: { sku, units: stock[sku] ?? 0 } };
        },
      }),
    ],
    assess: () => ({ kind: "handoff", reason: { code: "STOCK_CHANGED", message: "B changed" } }),
  };
  const taskId = await taskAsking();
  const script: ScriptedStep[] = [
    { toolCalls: [{ name: "look_up_stock", arguments: { sku: "B" } }] },
    lookUpA,
    { content: "Done." },
  ];
  const options = {
    externalWait: quickProbes,
    leaseSeconds: 0.3,
    heartbeatIntervalMs: 100,
    onError: () => {},
  };
  const first = executorFor(businessPackage, script, options).executor;
  await first.runOnce();
  stock.B = 1;
  aUp = true;
  await sleep(Math.max(0, await nextProbeIn(taskId)) + 5);
  await wakeDueTasks(db);
  await expect(first.runOnce()).rejects.toThrow("executor dropped during the probe");
  await sweepUntilExpired(db, taskId);

  const second = executorFor(businessPackage, script, { ...options, owner: "executor-2" });
  expect((await second.executor.runOnce())?.result).toBe("handed_off");

  expect((await getHandoff(db, taskId))?.info).toMatchObject({
    reason: "RECHECK_HANDOFF",
    trigger: "LEASE_EXPIRED",
  });
});
