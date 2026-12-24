import { defaultFixture } from "@reckon/business-mock/test-support";
import {
  listRechecks,
  listUserVisibleMessages,
  listWriteIntents,
  type ModelRequest,
  postCustomerMessage,
  type ScriptedResponse,
  type ScriptedStep,
  wakeDueTasks,
} from "@reckon/kernel";
import { type RunSettingsInput, taskInRun } from "@reckon/kernel/testing";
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

const kettle = {
  orderId: "O1",
  lineId: "L1",
  quantity: 1,
  reason: "尺寸不合适",
  returnFeeCents: 800,
};
const atNewFee = (request: typeof kettle) => ({ ...request, returnFeeCents: 1200 });

const step = (...calls: [name: string, args: unknown][]): ScriptedResponse => ({
  toolCalls: calls.map(([name, args]) => ({ name, arguments: args })),
});
const onO1 = { orderId: "O1" };
const lookUpRules: [string, unknown] = ["query_aftersales_rules", onO1];
const lookUpAftersales: [string, unknown] = ["query_aftersales", onO1];
const lookUp = step(["query_order", onO1], lookUpAftersales, lookUpRules);
const requestFor = (parameters: unknown): [string, unknown] => [
  "request_confirmation",
  { tool: "submit_return", parameters, message: "请确认退货信息" },
];
const question: [string, unknown] = [
  "ask_user",
  { question: "运费 8 元，请问退货原因是什么？", slot: "reason" },
];
const submit = (parameters: unknown) => step(["submit_return", parameters]);

type BusinessChange =
  | { kind: "return_fee"; returnFeeCents: number }
  | { kind: "order_refunded"; orderId: string };
const feeRaised: BusinessChange = { kind: "return_fee", returnFeeCents: 1200 };
const orderRefunded: BusinessChange = { kind: "order_refunded", orderId: "O1" };

async function changeBusiness(change: BusinessChange): Promise<void> {
  const response = await env.mock.app.inject({
    method: "POST",
    url: "/admin/business-changes",
    payload: { changes: [change] },
  });
  expect(response.statusCode).toBe(204);
}

async function waitAtLastStep(script: ScriptedStep[]): Promise<void> {
  const last = script.at(-1) as ScriptedResponse;
  const { outcome } = await env.runTurn([
    ...script.slice(0, -1),
    async () => {
      await env.mock.configure({ unavailability: { scope: "reads", durationMs: 60_000 } });
      return last;
    },
  ]);
  expect(outcome?.result).toBe("waiting_external");
  await env.mock.configure({ unavailability: null });
  await wakeDueTasks(env.db, { now: () => new Date(Date.now() + 61_000) });
}

const entries = ["takeover", "external wait"] as const;
type Entry = (typeof entries)[number];

async function interruptAtRules(
  entry: Entry,
  taskId: string,
  script: ScriptedStep[],
): Promise<void> {
  await (entry === "takeover"
    ? env.crashTurn(script, {
        taskId,
        at: { point: "after_read_before_checkpoint", target: "query_aftersales_rules", nth: 2 },
      })
    : waitAtLastStep(script));
}

async function newTask(settings: RunSettingsInput = {}): Promise<string> {
  const taskId = await taskInRun(env.db, {
    retryPolicy: {
      maxAttempts: 2,
      initialBackoffMs: 10,
      backoffMultiplier: 1,
      requestTimeoutMs: 1000,
    },
    ...settings,
  });
  await postCustomerMessage(env.db, taskId, "我要退一个电水壶，尺寸不合适");
  return taskId;
}

async function shownToCustomer(taskId: string) {
  return (await listUserVisibleMessages(env.db, taskId)).flatMap(({ role, content, payload }) =>
    role === "agent" && payload?.kind !== "waiting_external" ? [payload ?? content] : [],
  );
}

const confirmationRequest = (parameters: unknown) =>
  expect.objectContaining({ kind: "confirmation_request", parameters });

async function aftersalesOf(lineId: string): Promise<unknown[]> {
  const response = await env.mock.app.inject({ url: "/customers/C1/aftersales" });
  return response.json().filter((record: { lineId: string }) => record.lineId === lineId);
}

const returnedAtNewFee = { returnFeeCents: 1200, returnShipment: { id: expect.any(String) } };

const feeFoundRaised = {
  disposition: "reconfirm",
  reason: { code: "RETURN_FEE_CHANGED" },
  changes: [
    {
      tool: "query_aftersales_rules",
      before: { returnFeeCents: 800 },
      after: { returnFeeCents: 1200 },
    },
  ],
};

function endOf(request: ModelRequest | undefined, count: number) {
  return (request?.messages ?? [])
    .slice(-count)
    .map(({ role, content }) => ({ role, content: JSON.parse(content ?? "null") }));
}

const withheld = {
  role: "tool",
  content: { error: { code: "WITHHELD_FROM_CUSTOMER", message: expect.any(String) } },
};
const notice = (disposition: string, code: string) => ({
  role: "system",
  content: { recheck: { disposition, reason: { code } } },
});

test.each(entries.flatMap((entry) => [true, false].map((checkFee) => ({ entry, checkFee }))))(
  "after a $entry finds the fee raised, the confirmation request decided before is withheld and the customer only ever confirms the new fee (fee check $checkFee)",
  async ({ entry, checkFee }) => {
    await env.mock.configure({ checkFee });
    const taskId = await newTask();
    await interruptAtRules(entry, taskId, [lookUp, step(lookUpRules, requestFor(kettle))]);
    await changeBusiness(feeRaised);

    const peer = await env.runTurn([step(requestFor(atNewFee(kettle)))]);

    expect(peer.outcome).toEqual({ taskId, result: "waiting_user" });
    expect(await listRechecks(env.db, taskId)).toMatchObject([feeFoundRaised]);
    expect(endOf(peer.model.requests[0], 3)).toMatchObject([
      { role: "tool", content: { returnFeeCents: 1200 } },
      withheld,
      notice("reconfirm", "RETURN_FEE_CHANGED"),
    ]);
    expect(await shownToCustomer(taskId)).toEqual([confirmationRequest(atNewFee(kettle))]);

    await confirmLatestRequest(env.db, taskId);
    await env.runTurn([submit(atNewFee(kettle)), { content: "退货已提交。" }]);

    expect(await aftersalesOf("L1")).toMatchObject([returnedAtNewFee]);
  },
);

const interactions: { asked: string; call: [string, unknown] }[] = [
  { asked: "confirmation request", call: requestFor(kettle) },
  { asked: "question", call: question },
];

test.each(entries.flatMap((entry) => interactions.map((asked) => ({ entry, ...asked }))))(
  "after a $entry finds the order refunded, the $asked decided before is withheld and nothing is written",
  async ({ entry, call }) => {
    const taskId = await newTask();
    await interruptAtRules(entry, taskId, [lookUp, step(lookUpRules, call)]);
    await changeBusiness(orderRefunded);

    const peer = await env.runTurn([{ content: "订单已退款，无法再办理退货。" }]);

    expect(peer.outcome).toEqual({ taskId, result: "waiting_user" });
    expect(await listRechecks(env.db, taskId)).toMatchObject([
      { disposition: "stop", reason: { code: "ORDER_REFUNDED" } },
    ]);
    expect(endOf(peer.model.requests[0], 2)).toMatchObject([
      withheld,
      notice("stop", "ORDER_REFUNDED"),
    ]);
    expect(await shownToCustomer(taskId)).toEqual(["订单已退款，无法再办理退货。"]);
    expect(await listWriteIntents(env.db, taskId)).toEqual([]);
  },
);

test.each(entries)(
  "after a %s finds an order refunded that the model only saw in the list, the request for it decided before is withheld, though nothing was ever confirmed",
  async (entry) => {
    const taskId = await newTask();
    await interruptAtRules(entry, taskId, [
      step(["query_order", {}], lookUpRules),
      step(lookUpRules, requestFor(kettle)),
    ]);
    await changeBusiness(orderRefunded);

    const peer = await env.runTurn([{ content: "订单已退款，无法再办理退货。" }]);

    expect(peer.outcome).toEqual({ taskId, result: "waiting_user" });
    expect(await listRechecks(env.db, taskId)).toMatchObject([
      {
        disposition: "stop",
        reason: { code: "ORDER_REFUNDED" },
        changes: [
          {
            tool: "query_order",
            parameters: {},
            before: { orders: [{ id: "O1", status: "delivered" }] },
            after: { orders: [{ id: "O1", status: "refunded" }] },
          },
        ],
      },
    ]);
    expect(endOf(peer.model.requests[0], 2)).toMatchObject([
      withheld,
      notice("stop", "ORDER_REFUNDED"),
    ]);
    expect(await shownToCustomer(taskId)).toEqual(["订单已退款，无法再办理退货。"]);
    expect(await listWriteIntents(env.db, taskId)).toEqual([]);
  },
);

test.each(entries)(
  "with the kettle confirmed but not begun, a %s that finds the fee raised on another order withholds the request decided for that order",
  async (entry) => {
    const { policy, orders } = defaultFixture();
    await env.mock.reset("seed-1", {
      policy,
      orders: orders.map((order) => ({ ...order, customerId: "C1" })),
    });
    const lamp = { ...kettle, orderId: "O2" };
    const lookUpLampRules: [string, unknown] = ["query_aftersales_rules", { orderId: "O2" }];
    const taskId = await newTask();
    await env.runTurn([step(["query_order", onO1]), step(requestFor(kettle))]);
    await confirmLatestRequest(env.db, taskId);
    const before = await shownToCustomer(taskId);
    await interruptAtRules(entry, taskId, [
      step(["query_order", { orderId: "O2" }], lookUpLampRules),
      step(lookUpLampRules, requestFor(lamp)),
    ]);
    await changeBusiness(feeRaised);

    const peer = await env.runTurn([step(requestFor(atNewFee(lamp)))]);

    expect(peer.outcome).toEqual({ taskId, result: "waiting_user" });
    expect(await listRechecks(env.db, taskId)).toMatchObject([
      {
        ...feeFoundRaised,
        changes: [{ ...feeFoundRaised.changes[0], parameters: { orderId: "O2" } }],
      },
    ]);
    expect(endOf(peer.model.requests[0], 2)).toMatchObject([
      withheld,
      notice("reconfirm", "RETURN_FEE_CHANGED"),
    ]);
    expect(before).toEqual([confirmationRequest(kettle)]);
    expect((await shownToCustomer(taskId)).slice(before.length)).toEqual([
      confirmationRequest(atNewFee(lamp)),
    ]);
    expect(await listWriteIntents(env.db, taskId)).toEqual([]);
  },
);

test.each(entries)(
  "after a %s finds the fee raised, the question decided before is withheld too: the model asks again knowing the new fee",
  async (entry) => {
    const taskId = await newTask();
    await interruptAtRules(entry, taskId, [lookUp, step(lookUpRules, question)]);
    await changeBusiness(feeRaised);
    const askedAgain = { question: "运费已变为 12 元，请问退货原因是什么？", slot: "reason" };

    const peer = await env.runTurn([step(["ask_user", askedAgain])]);

    expect(await listRechecks(env.db, taskId)).toMatchObject([feeFoundRaised]);
    expect(endOf(peer.model.requests[0], 2)).toMatchObject([
      withheld,
      notice("reconfirm", "RETURN_FEE_CHANGED"),
    ]);
    const messages = await listUserVisibleMessages(env.db, taskId);
    expect(messages.map(({ content }) => content)).not.toContain("运费 8 元，请问退货原因是什么？");
    expect(messages.at(-1)).toMatchObject({ content: askedAgain.question });
  },
);

test.each([
  { crashedAt: "query_aftersales_rules", second: "reconfirm" },
  { crashedAt: "query_aftersales", second: "continue" },
])(
  "a peer that crashes at $crashedAt after its recheck, so that the next recheck says $second, changes nothing for the customer",
  async ({ crashedAt, second }) => {
    const taskId = await newTask();
    await env.crashTurn([lookUp, step(lookUpRules, lookUpAftersales, requestFor(kettle))], {
      taskId,
      at: { point: "after_read_before_checkpoint", target: "query_aftersales_rules", nth: 2 },
    });
    await changeBusiness(feeRaised);
    await env.crashTurn([], {
      taskId,
      at: { point: "after_read_before_checkpoint", target: crashedAt },
    });

    const peer = await env.runTurn([step(requestFor(atNewFee(kettle)))]);

    const rechecks = await listRechecks(env.db, taskId);
    expect(rechecks).toHaveLength(2);
    expect(rechecks).toMatchObject([feeFoundRaised, { disposition: second }]);
    expect(peer.model.requests).toHaveLength(1);
    const notices = rechecks.filter(({ disposition }) => disposition !== "continue").length;
    expect(endOf(peer.model.requests[0], 1 + notices)).toMatchObject([
      withheld,
      ...Array(notices).fill(notice("reconfirm", "RETURN_FEE_CHANGED")),
    ]);
    expect(await shownToCustomer(taskId)).toEqual([confirmationRequest(atNewFee(kettle))]);

    await confirmLatestRequest(env.db, taskId);
    await env.runTurn([submit(atNewFee(kettle)), { content: "退货已提交。" }]);
    expect(await aftersalesOf("L1")).toMatchObject([returnedAtNewFee]);
  },
);

test("a question withheld by a stop after an external wait stays withheld when the peer crashes and the next recheck finds nothing new", async () => {
  const taskId = await newTask();
  const lookUpOrder: [string, unknown] = ["query_order", onO1];
  await interruptAtRules("external wait", taskId, [
    lookUp,
    step(lookUpOrder, lookUpAftersales, question),
  ]);
  await changeBusiness(orderRefunded);
  await env.crashTurn([], {
    taskId,
    at: { point: "after_read_before_checkpoint", target: "query_aftersales" },
  });

  const peer = await env.runTurn([{ content: "订单已退款，无法再办理退货。" }]);

  expect(await listRechecks(env.db, taskId)).toMatchObject([
    { disposition: "stop", reason: { code: "ORDER_REFUNDED" } },
    { disposition: "continue", changes: [] },
  ]);
  expect(endOf(peer.model.requests[0], 2)).toMatchObject([
    withheld,
    notice("stop", "ORDER_REFUNDED"),
  ]);
  expect(await shownToCustomer(taskId)).toEqual(["订单已退款，无法再办理退货。"]);
  expect(await listWriteIntents(env.db, taskId)).toEqual([]);
});

test.each(
  entries.flatMap((entry) => [
    { entry, change: "nothing", changes: [] },
    {
      entry,
      change: "another order's refund",
      changes: [{ kind: "order_refunded", orderId: "O2" } as const],
    },
  ]),
)(
  "after a $entry with $change changed, the confirmation request goes out as decided and the model reads what it would have read undisturbed",
  async ({ entry, changes }) => {
    const { policy, orders } = defaultFixture();
    await env.mock.reset("seed-1", {
      policy,
      orders: orders.map((order) => ({ ...order, customerId: "C1" })),
    });
    const script = [
      step(["query_order", onO1], ["query_order", {}], lookUpRules),
      step(lookUpRules, requestFor(kettle)),
    ];
    const nextRequest = async (taskId: string) => {
      expect(await shownToCustomer(taskId)).toEqual([confirmationRequest(kettle)]);
      await confirmLatestRequest(env.db, taskId);
      return (await env.runTurn([{ content: "好的。" }])).model.requests;
    };
    const undisturbed = await newTask();
    await env.runTurn(script);
    const expected = await nextRequest(undisturbed);
    const taskId = await newTask();
    await interruptAtRules(entry, taskId, script);
    for (const change of changes) {
      await changeBusiness(change);
    }

    const peer = await env.runTurn([]);

    expect(peer.outcome).toEqual({ taskId, result: "waiting_user" });
    expect(await listRechecks(env.db, taskId)).toMatchObject([
      { disposition: "continue", changes: changes.map(() => ({ tool: "query_order" })) },
    ]);
    expect(await nextRequest(taskId)).toEqual(expected);
  },
);

test("without the recheck, the old confirmation request still goes out: that is what the arm measures", async () => {
  const taskId = await newTask({ arm: "no_recheck" });
  await interruptAtRules("takeover", taskId, [lookUp, step(lookUpRules, requestFor(kettle))]);
  await changeBusiness(feeRaised);

  const peer = await env.runTurn([]);

  expect(peer.outcome).toEqual({ taskId, result: "waiting_user" });
  expect(await listRechecks(env.db, taskId)).toEqual([]);
  expect(await shownToCustomer(taskId)).toEqual([confirmationRequest(kettle)]);
});

test("a rerun turn drops the calls decided before the crash and decides afresh, with no recheck and nothing withheld", async () => {
  const taskId = await newTask({ arm: "turn_rerun" });
  await interruptAtRules("takeover", taskId, [lookUp, step(lookUpRules, requestFor(kettle))]);
  await changeBusiness(feeRaised);

  const peer = await env.runTurn([lookUp, step(requestFor(atNewFee(kettle)))]);

  expect(peer.outcome).toEqual({ taskId, result: "waiting_user" });
  expect(await listRechecks(env.db, taskId)).toEqual([]);
  expect(peer.model.requests[0]?.messages.map(({ role }) => role)).toEqual(["system", "user"]);
  expect(await shownToCustomer(taskId)).toEqual([confirmationRequest(atNewFee(kettle))]);
});

const mug = { ...kettle, lineId: "L2" };

test.each(entries.flatMap((entry) => [true, false].map((checkFee) => ({ entry, checkFee }))))(
  "with the kettle's return finished, a $entry that finds the fee raised withholds the mug's request decided before, and the mug goes out at the new fee (fee check $checkFee)",
  async ({ entry, checkFee }) => {
    await env.mock.configure({ checkFee });
    const taskId = await newTask();
    await env.runTurn([lookUp, step(requestFor(kettle))]);
    await confirmLatestRequest(env.db, taskId);
    await env.runTurn([submit(kettle), { content: "电水壶已处理。" }]);
    expect((await listWriteIntents(env.db, taskId)).map(({ state }) => state)).toEqual([
      "CONFIRMED",
      "CONFIRMED",
    ]);
    const before = await shownToCustomer(taskId);
    await postCustomerMessage(env.db, taskId, "马克杯也要退");
    await interruptAtRules(entry, taskId, [lookUp, step(lookUpRules, requestFor(mug))]);
    await changeBusiness(feeRaised);

    const peer = await env.runTurn([step(requestFor(atNewFee(mug)))]);

    expect(await listRechecks(env.db, taskId)).toMatchObject([feeFoundRaised]);
    expect(endOf(peer.model.requests[0], 2)).toMatchObject([
      withheld,
      notice("reconfirm", "RETURN_FEE_CHANGED"),
    ]);
    expect((await shownToCustomer(taskId)).slice(before.length)).toEqual([
      confirmationRequest(atNewFee(mug)),
    ]);

    await confirmLatestRequest(env.db, taskId);
    await env.runTurn([submit(atNewFee(mug)), { content: "退货已提交。" }]);

    expect(await aftersalesOf("L2")).toMatchObject([returnedAtNewFee]);
  },
);
