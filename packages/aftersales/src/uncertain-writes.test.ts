import { listWriteIntents, type WriteOperationDeclaration } from "@reckon/kernel";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createAftersalesPackage } from "./index.ts";
import {
  type AftersalesUnderTest,
  lastToolResult,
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

interface ListedAftersales {
  id: string;
  clientRef: string;
  returnShipment: { clientRef: string } | null;
}

async function aftersalesOf(customerId: string): Promise<ListedAftersales[]> {
  const response = await env.mock.app.inject({ url: `/customers/${customerId}/aftersales` });
  return response.json();
}

function withoutDeadline<Document extends object>(document: Document | null | undefined) {
  if (document == null) {
    return document;
  }
  const { deadline: _deadline, ...shown } = document as Document & { deadline?: string };
  return shown;
}

const kettleReturn = {
  orderId: "O1",
  lineId: "L1",
  quantity: 1,
  reason: "尺寸不合适",
  returnFeeCents: 800,
};

const submit = { toolCalls: [{ name: "submit_return", arguments: kettleReturn }] };

test("an aftersales order whose response was lost is found by its client ref and the return goes on, with one order", async () => {
  await env.mock.configure({ dropConnectionAfterCommit: ["create_aftersales"] });
  const taskId = await env.confirmedReturn("C1", kettleReturn);

  const { model } = await env.runTurn([submit, { content: "退货已提交。" }]);

  const [record, ...others] = await aftersalesOf("C1");
  expect(others).toEqual([]);
  expect(record?.returnShipment).not.toBeNull();
  expect(await listWriteIntents(env.db, taskId)).toMatchObject([
    { operation: "create_aftersales", state: "VERIFIED_DONE", result: { id: record?.id } },
    { operation: "create_return_shipment", state: "CONFIRMED" },
  ]);
  expect(lastToolResult(model.requests[1])).toEqual({
    create_aftersales: { ...withoutDeadline(record), returnShipment: null },
    create_return_shipment: withoutDeadline(record?.returnShipment),
  });
});

test("a return shipment whose response was lost is found by its client ref, and no second one is made", async () => {
  await env.mock.configure({ dropConnectionAfterCommit: ["create_return_shipment"] });
  const taskId = await env.confirmedReturn("C1", kettleReturn);

  const { model } = await env.runTurn([submit, { content: "退货已提交。" }]);

  const [record, ...others] = await aftersalesOf("C1");
  expect(others).toEqual([]);
  expect(await listWriteIntents(env.db, taskId)).toMatchObject([
    { operation: "create_aftersales", state: "CONFIRMED" },
    {
      operation: "create_return_shipment",
      state: "VERIFIED_DONE",
      result: { clientRef: record?.returnShipment?.clientRef },
    },
  ]);
  expect(lastToolResult(model.requests[1])).toEqual({
    create_aftersales: expect.not.objectContaining({ deadline: expect.anything() }),
    create_return_shipment: withoutDeadline(record?.returnShipment),
  });
});

function submitReturnOperations(businessServiceUrl: string): WriteOperationDeclaration[] {
  const tool = createAftersalesPackage({ businessServiceUrl }).tools.find(
    (candidate) => candidate.name === "submit_return",
  );
  if (tool?.kind !== "write") {
    throw new Error("submit_return is not a write tool");
  }
  return [...tool.operations];
}

test("verification finds no write under an operation ID the business service never received", async () => {
  const [createAftersales, createReturnShipment] = submitReturnOperations(env.businessServiceUrl);
  const signal = new AbortController().signal;

  const verified = await Promise.all([
    createAftersales?.verify({
      parameters: { customerId: "C1", ...kettleReturn },
      operationId: "never-sent",
      signal,
    }),
    createReturnShipment?.verify({
      parameters: { customerId: "C1", aftersalesId: "AS-NONE" },
      operationId: "never-sent",
      signal,
    }),
  ]);

  expect(verified).toEqual([{ status: "absent" }, { status: "absent" }]);
});

test("an operation ID the business service already holds for other parameters is reported as a mismatch, not a rejection", async () => {
  const [createAftersales] = submitReturnOperations(env.businessServiceUrl);
  const request = {
    operationId: "op-1",
    deadline: new Date(Date.now() + 60_000),
    signal: new AbortController().signal,
  };
  await createAftersales?.send({ ...request, parameters: { customerId: "C1", ...kettleReturn } });

  const reused = await createAftersales?.send({
    ...request,
    parameters: { customerId: "C1", ...kettleReturn, quantity: 2 },
  });

  expect(reused).toMatchObject({
    status: "parameter_mismatch",
    error: { code: "IDEMPOTENCY_KEY_PARAMETER_MISMATCH" },
  });
});

test.each(["key", "none"] as const)(
  "in %s idempotency mode a write reaching the business service past its deadline is reported as late, not as a rejection",
  async (idempotencyMode) => {
    await env.mock.configure({ idempotencyMode });
    const [createAftersales] = submitReturnOperations(env.businessServiceUrl);

    const late = await createAftersales?.send({
      parameters: { customerId: "C1", ...kettleReturn },
      operationId: "op-1",
      deadline: new Date(Date.now() - 1_000),
      signal: new AbortController().signal,
    });

    expect(late).toMatchObject({
      status: "deadline_exceeded",
      error: { code: "DEADLINE_EXCEEDED" },
    });
    expect(await aftersalesOf("C1")).toEqual([]);
  },
);

test("verification reports the business service as unavailable when it does not answer", async () => {
  const [createAftersales] = submitReturnOperations("http://127.0.0.1:1");

  const verified = await createAftersales?.verify({
    parameters: { customerId: "C1", ...kettleReturn },
    operationId: "op-1",
    signal: new AbortController().signal,
  });

  expect(verified).toMatchObject({
    status: "unavailable",
    error: { code: "SERVICE_UNAVAILABLE" },
  });
});
