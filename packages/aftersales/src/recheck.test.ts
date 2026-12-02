import {
  createExecutor,
  createScriptedModel,
  createTask,
  type ExecutorOptions,
  type FaultPoint,
  getHandoff,
  getTask,
  listRechecks,
  listWriteIntents,
  postCustomerMessage,
  type ScriptedStep,
} from "@reckon/kernel";
import { sweepUntilExpired } from "@reckon/kernel/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createAftersalesPackage } from "./index.ts";
import {
  type AftersalesUnderTest,
  confirmLatestRequest,
  startAftersalesUnderTest,
} from "./test-support.ts";

// Recovery with the aftersales rules against the business mock: the executor drops itself
// mid-return, the business data changes while it is down, and a peer takes over.
let env: AftersalesUnderTest;

beforeAll(async () => {
  env = await startAftersalesUnderTest();
});

afterAll(async () => {
  await env.close();
});

beforeEach(async () => {
  await env.mock.reset();
});

const kettleReturn = {
  orderId: "O1",
  lineId: "L1",
  quantity: 1,
  reason: "尺寸不合适",
  returnFeeCents: 800,
};

const submit = (parameters: unknown = kettleReturn) => ({
  toolCalls: [{ name: "submit_return", arguments: parameters }],
});

const askToConfirm = (parameters: unknown) => ({
  toolCalls: [
    {
      name: "request_confirmation",
      arguments: { tool: "submit_return", parameters, message: "请确认退货信息" },
    },
  ],
});

async function runTurn(script: ScriptedStep[], options: Partial<ExecutorOptions> = {}) {
  const model = createScriptedModel(script);
  const executor = createExecutor({
    db: env.db,
    owner: "executor-1",
    businessPackage: createAftersalesPackage({ businessServiceUrl: env.businessServiceUrl }),
    model,
    writeDeadlineMs: 200,
    verificationMarginMs: 100,
    ...options,
  });
  return { model, outcome: await executor.runOnce() };
}

// Turn 1 reads the order, its applications and its rules, then asks to confirm the return; the
// customer confirms. Turn 2 submits it, and its executor drops itself at `dropAt`.
async function droppedWhileReturning(dropAt: FaultPoint["name"]): Promise<string> {
  const task = await createTask(env.db, { customerId: "C1" });
  await postCustomerMessage(env.db, task.id, "我要退一个电水壶");
  await runTurn([
    {
      toolCalls: [
        { name: "query_order", arguments: { orderId: "O1" } },
        { name: "query_aftersales", arguments: { orderId: "O1" } },
        { name: "query_aftersales_rules", arguments: { orderId: "O1" } },
      ],
    },
    askToConfirm(kettleReturn),
  ]);
  await confirmLatestRequest(env.db, task.id);
  const crash = new Error(`executor dropped at ${dropAt}`);
  await expect(
    runTurn([submit()], {
      leaseSeconds: 0.5,
      heartbeatIntervalMs: 100,
      onFaultPoint(point) {
        if (
          point.name === dropAt &&
          "operation" in point &&
          point.operation === "create_aftersales"
        ) {
          throw crash;
        }
      },
    }),
  ).rejects.toThrow(crash);
  await sweepUntilExpired(env.db, task.id);
  return task.id;
}

async function changeBusiness(...changes: unknown[]): Promise<void> {
  const response = await env.mock.app.inject({
    method: "POST",
    url: "/admin/business-changes",
    payload: { changes },
  });
  expect(response.statusCode).toBe(204);
}

async function aftersalesOf(customerId: string) {
  const response = await env.mock.app.inject({ url: `/customers/${customerId}/aftersales` });
  return response.json();
}

test("an aftersales order whose response was lost is not taken for a conflicting application: the return goes on as if nothing had happened", async () => {
  await env.mock.configure({ dropConnectionAfterCommit: ["create_aftersales"] });
  const taskId = await droppedWhileReturning("after_unknown");

  const peer = await runTurn([{ content: "退货已提交。" }]);

  expect(peer.outcome).toEqual({ taskId, result: "waiting_user" });
  // Verification found the order; the recheck saw it among the applications, and the kettle it
  // claims, and took both for the task's own.
  expect(await listRechecks(env.db, taskId)).toMatchObject([
    {
      disposition: "continue",
      changes: [{ tool: "query_order" }, { tool: "query_aftersales" }],
    },
  ]);
  expect(peer.model.requests[0]?.messages.filter((m) => m.role === "system")).toHaveLength(1);
  expect((await listWriteIntents(env.db, taskId)).map((intent) => intent.state)).toEqual([
    "VERIFIED_DONE",
    "CONFIRMED",
  ]);
  expect(await aftersalesOf("C1")).toMatchObject([
    { clientRef: expect.any(String), returnShipment: { id: expect.any(String) } },
  ]);
});

test("a return fee changed during the fault is found by the recheck: the customer confirms again and the return goes out with the new fee", async () => {
  const taskId = await droppedWhileReturning("after_prepared");
  await changeBusiness({ kind: "return_fee", returnFeeCents: 1200 });
  const newFee = { ...kettleReturn, returnFeeCents: 1200 };

  const peer = await runTurn([askToConfirm(newFee)]);

  expect(peer.outcome).toEqual({ taskId, result: "waiting_user" });
  expect(await listRechecks(env.db, taskId)).toMatchObject([
    { disposition: "reconfirm", reason: { code: "RETURN_FEE_CHANGED" } },
  ]);
  expect(await aftersalesOf("C1")).toEqual([]);

  await confirmLatestRequest(env.db, taskId);
  await runTurn([submit(newFee), { content: "退货已提交。" }]);

  expect(await aftersalesOf("C1")).toMatchObject([
    { returnFeeCents: 1200, returnShipment: { id: expect.any(String) } },
  ]);
});

test("an order refunded during the fault before anything was written stops the return", async () => {
  const taskId = await droppedWhileReturning("after_prepared");
  await changeBusiness({ kind: "order_refunded", orderId: "O1" });

  const peer = await runTurn([{ content: "订单已退款，无法再办理退货。" }]);

  expect(peer.outcome).toEqual({ taskId, result: "waiting_user" });
  expect(await listRechecks(env.db, taskId)).toMatchObject([
    { disposition: "stop", reason: { code: "ORDER_REFUNDED" } },
  ]);
  expect((await listWriteIntents(env.db, taskId)).map((intent) => intent.state)).toEqual([
    "CANCELLED",
  ]);
  expect(await aftersalesOf("C1")).toEqual([]);
});

test("an order refunded between the two writes hands the task off: the return cannot be stopped cleanly", async () => {
  const taskId = await droppedWhileReturning("after_write_confirmed");
  await changeBusiness({ kind: "order_refunded", orderId: "O1" });

  const peer = await runTurn([]);

  expect(peer.outcome).toEqual({ taskId, result: "handed_off" });
  expect(await getTask(env.db, taskId)).toMatchObject({
    state: "HANDED_OFF",
    handoffReason: "RECHECK_HANDOFF",
  });
  expect(await aftersalesOf("C1")).toMatchObject([{ returnShipment: null }]);
  // The next step names the change, instead of finishing a return the refund overtook.
  const handoff = await getHandoff(env.db, taskId);
  expect(handoff?.info).toMatchObject({
    reason: "RECHECK_HANDOFF",
    detail: { code: "ORDER_REFUNDED" },
    nextStep: expect.stringContaining("订单 O1 已退款"),
  });
  expect(handoff?.info.nextStep).not.toContain("生成寄回单");
});
