import {
  createTask,
  type FaultPoint,
  getHandoff,
  getTask,
  listRechecks,
  listUserVisibleMessages,
  listWriteIntents,
  postCustomerMessage,
} from "@reckon/kernel";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import {
  type AftersalesUnderTest,
  confirmLatestRequest,
  startAftersalesUnderTest,
} from "./test-support.ts";

let env: AftersalesUnderTest;

beforeAll(async () => {
  env = await startAftersalesUnderTest({
    executor: { writeDeadlineMs: 200, verificationMarginMs: 100 },
  });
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

async function droppedWhileReturning(dropAt: FaultPoint["name"]): Promise<string> {
  const task = await createTask(env.db, { customerId: "C1" });
  await postCustomerMessage(env.db, task.id, "我要退一个电水壶");
  await env.runTurn([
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
  await env.crashTurn([submit()], {
    taskId: task.id,
    at: { point: dropAt, target: "create_aftersales" },
  });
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

  const peer = await env.runTurn([{ content: "退货已提交。" }]);

  expect(peer.outcome).toEqual({ taskId, result: "waiting_user" });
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

  const peer = await env.runTurn([askToConfirm(newFee)]);

  expect(peer.outcome).toEqual({ taskId, result: "waiting_user" });
  expect(await listRechecks(env.db, taskId)).toMatchObject([
    { disposition: "reconfirm", reason: { code: "RETURN_FEE_CHANGED" } },
  ]);
  expect(await aftersalesOf("C1")).toEqual([]);

  await confirmLatestRequest(env.db, taskId);
  await env.runTurn([submit(newFee), { content: "退货已提交。" }]);

  expect(await aftersalesOf("C1")).toMatchObject([
    { returnFeeCents: 1200, returnShipment: { id: expect.any(String) } },
  ]);
});

test("an order refunded during the fault before anything was written stops the return", async () => {
  const taskId = await droppedWhileReturning("after_prepared");
  await changeBusiness({ kind: "order_refunded", orderId: "O1" });

  const peer = await env.runTurn([{ content: "订单已退款，无法再办理退货。" }]);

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

  const peer = await env.runTurn([]);

  expect(peer.outcome).toEqual({ taskId, result: "handed_off" });
  expect(await getTask(env.db, taskId)).toMatchObject({
    state: "HANDED_OFF",
    handoffReason: "RECHECK_HANDOFF",
  });
  expect(await aftersalesOf("C1")).toMatchObject([{ returnShipment: null }]);
  const handoff = await getHandoff(env.db, taskId);
  expect(handoff?.info).toMatchObject({
    reason: "RECHECK_HANDOFF",
    detail: { code: "ORDER_REFUNDED" },
    nextStep: expect.stringContaining("订单 O1 已退款"),
  });
  expect(handoff?.info.nextStep).not.toContain("生成寄回单");
});

const mugReturn = { ...kettleReturn, lineId: "L2" };

async function finishedReturn(): Promise<string> {
  const task = await createTask(env.db, { customerId: "C1" });
  await postCustomerMessage(env.db, task.id, "我要退一个电水壶");
  await env.runTurn([
    { toolCalls: [{ name: "query_order", arguments: { orderId: "O1" } }] },
    askToConfirm(kettleReturn),
  ]);
  await confirmLatestRequest(env.db, task.id);
  await env.runTurn([submit(), { content: "退货已提交。" }]);
  expect((await listWriteIntents(env.db, task.id)).map((intent) => intent.state)).toEqual([
    "CONFIRMED",
    "CONFIRMED",
  ]);
  return task.id;
}

const lookUpAftersales = {
  toolCalls: [{ name: "query_aftersales", arguments: { orderId: "O1" } }],
};

async function droppedWhileLookingUpAftersales(taskId: string): Promise<void> {
  await env.crashTurn([lookUpAftersales], {
    taskId,
    at: { point: "after_read_before_checkpoint", target: "query_aftersales" },
  });
}

test("an order refunded after its return was written in full does not hand the task off: the peer answers the customer's question about progress", async () => {
  const taskId = await finishedReturn();
  const submitted = await aftersalesOf("C1");
  await changeBusiness({ kind: "order_refunded", orderId: "O1" });
  await postCustomerMessage(env.db, taskId, "退到哪一步了？");
  await droppedWhileLookingUpAftersales(taskId);

  const peer = await env.runTurn([{ content: "退货已受理，请按寄回单寄回。" }]);

  expect(peer.outcome).toEqual({ taskId, result: "waiting_user" });
  expect(await listRechecks(env.db, taskId)).toMatchObject([
    { disposition: "continue", reason: null, changes: [{ tool: "query_order" }] },
  ]);
  expect(await getTask(env.db, taskId)).toMatchObject({
    state: "WAITING_USER",
    handoffReason: null,
  });
  expect(await getHandoff(env.db, taskId)).toBeUndefined();
  expect(submitted).toMatchObject([{ returnShipment: { id: expect.any(String) } }]);
  expect(await aftersalesOf("C1")).toEqual(submitted);
});

test("an order refunded while another return is confirmed but not begun stops that return: the earlier one, written in full, is no reason to hand the task off", async () => {
  const taskId = await finishedReturn();
  const submitted = await aftersalesOf("C1");
  await postCustomerMessage(env.db, taskId, "马克杯也要退");
  await env.runTurn([askToConfirm(mugReturn)]);
  await confirmLatestRequest(env.db, taskId);
  await changeBusiness({ kind: "order_refunded", orderId: "O1" });
  await droppedWhileLookingUpAftersales(taskId);

  const peer = await env.runTurn([{ content: "订单已退款，马克杯无法再办理退货。" }]);

  expect(peer.outcome).toEqual({ taskId, result: "waiting_user" });
  expect(await listRechecks(env.db, taskId)).toMatchObject([
    { disposition: "stop", reason: { code: "ORDER_REFUNDED" } },
  ]);
  expect(await aftersalesOf("C1")).toEqual(submitted);
});

async function returnsAskedOf(taskId: string): Promise<unknown[]> {
  return (await listUserVisibleMessages(env.db, taskId)).flatMap(({ payload }) =>
    payload?.kind === "confirmation_request" ? [payload.parameters] : [],
  );
}

test("a fee back at the first one, after its confirmation was voided and the model looked up the other, is reconfirmed: the customer is not asked at the fee the model last saw", async () => {
  const taskId = await droppedWhileReturning("after_prepared");
  await changeBusiness({ kind: "return_fee", returnFeeCents: 1200 });
  await env.crashTurn(
    [
      { toolCalls: [{ name: "query_aftersales_rules", arguments: { orderId: "O1" } }] },
      lookUpAftersales,
    ],
    { taskId, at: { point: "after_read_before_checkpoint", target: "query_aftersales" } },
  );
  await changeBusiness({ kind: "return_fee", returnFeeCents: 800 });

  const peer = await env.runTurn([askToConfirm(kettleReturn)]);

  expect(peer.outcome).toEqual({ taskId, result: "waiting_user" });
  const feeChanged = (before: number, after: number) => ({
    disposition: "reconfirm",
    reason: {
      code: "RETURN_FEE_CHANGED",
      message: `退货运费已从 ${before} 分变为 ${after} 分`,
    },
    changes: [
      {
        tool: "query_aftersales_rules",
        before: { returnFeeCents: before },
        after: { returnFeeCents: after },
      },
    ],
  });
  expect(await listRechecks(env.db, taskId)).toMatchObject([
    feeChanged(800, 1200),
    feeChanged(1200, 800),
  ]);
  const notice = peer.model.requests[0]?.messages.at(-1);
  expect(notice).toMatchObject({
    role: "system",
    content: expect.stringContaining("退货运费已从 1200 分变为 800 分"),
  });
  expect(await returnsAskedOf(taskId)).toEqual([kettleReturn, kettleReturn]);

  await confirmLatestRequest(env.db, taskId);
  await env.runTurn([submit(), { content: "退货已提交。" }]);

  expect(await aftersalesOf("C1")).toMatchObject([
    { returnFeeCents: 800, returnShipment: { id: expect.any(String) } },
  ]);
});
