import type { AssessedWrite, AssessInput, ReadChange, WriteIntentState } from "@reckon/kernel";
import { expect, test } from "vitest";
import { createAftersalesPackage } from "./index.ts";

// The aftersales package's disposition rules, as the kernel calls them after a recheck.
function assess(input: Partial<AssessInput>) {
  const { assess } = createAftersalesPackage({ businessServiceUrl: "http://business.invalid" });
  if (assess === undefined) {
    throw new Error("The aftersales package has no assess hook");
  }
  return assess({
    customerId: "C1",
    changes: [],
    writeIntents: [],
    confirmation: { tool: "submit_return", parameters: kettleReturn },
    ...input,
  });
}

const kettleReturn = {
  orderId: "O1",
  lineId: "L1",
  quantity: 1,
  reason: "不想要了",
  returnFeeCents: 800,
};

function intents(create: WriteIntentState, ship?: WriteIntentState): AssessedWrite[] {
  const created: AssessedWrite = {
    operationId: "op-create",
    tool: "submit_return",
    operation: "create_aftersales",
    state: create,
    parameters: { customerId: "C1", ...kettleReturn },
  };
  return ship === undefined
    ? [created]
    : [
        created,
        {
          operationId: "op-ship",
          tool: "submit_return",
          operation: "create_return_shipment",
          state: ship,
          parameters: { customerId: "C1", aftersalesId: "AS-1" },
        },
      ];
}

function order(overrides: { status?: string; returnable?: number; id?: string } = {}) {
  return {
    id: overrides.id ?? "O1",
    customerId: "C1",
    status: overrides.status ?? "delivered",
    deliveredAt: "2026-11-30T00:00:00.000Z",
    lines: [
      {
        id: "L1",
        productName: "电水壶",
        quantity: 2,
        returnableQuantity: overrides.returnable ?? 2,
      },
      { id: "L2", productName: "马克杯", quantity: 1, returnableQuantity: 1 },
    ],
  };
}

function orderChange(before: unknown, after: unknown): ReadChange {
  return { tool: "query_order", parameters: { orderId: "O1" }, before, after };
}

function rules(overrides: { fee?: number; within?: boolean } = {}) {
  return {
    orderId: "O1",
    returnWindowDays: 7,
    returnDeadline: "2026-12-07T00:00:00.000Z",
    withinReturnWindow: overrides.within ?? true,
    returnFeeCents: overrides.fee ?? 800,
  };
}

function rulesChange(before: unknown, after: unknown): ReadChange {
  return { tool: "query_aftersales_rules", parameters: { orderId: "O1" }, before, after };
}

function application(clientRef: string | null, id = "AS-1") {
  return {
    id,
    orderId: "O1",
    lineId: "L1",
    quantity: 1,
    reason: "不想要了",
    status: "in_progress",
    returnFeeCents: 800,
    clientRef,
    deadline: null,
    returnShipment: null,
  };
}

function aftersalesChange(after: unknown[]): ReadChange {
  return {
    tool: "query_aftersales",
    parameters: { orderId: "O1" },
    before: { aftersales: [] },
    after: { aftersales: after },
  };
}

const feeChanged = rulesChange(rules(), rules({ fee: 1200 }));
const refunded = orderChange(order(), order({ status: "refunded", returnable: 0 }));

test("a changed return fee before the aftersales order exists calls for reconfirmation", () => {
  expect(assess({ changes: [feeChanged], writeIntents: intents("PREPARED") })).toEqual({
    kind: "reconfirm",
    reason: { code: "RETURN_FEE_CHANGED", message: expect.stringContaining("1200") },
  });
  expect(assess({ changes: [feeChanged], writeIntents: intents("VERIFIED_ABSENT") })).toMatchObject(
    { kind: "reconfirm" },
  );
});

test("a changed return fee once the aftersales order was created does not affect it: continue", () => {
  expect(assess({ changes: [feeChanged], writeIntents: intents("CONFIRMED", "PREPARED") })).toEqual(
    { kind: "continue" },
  );
});

test("a refunded order stops the task while nothing of it is written, and hands it off once a write took effect", () => {
  expect(assess({ changes: [refunded], writeIntents: intents("PREPARED") })).toEqual({
    kind: "stop",
    reason: { code: "ORDER_REFUNDED", message: expect.any(String) },
  });
  expect(
    assess({ changes: [refunded], writeIntents: intents("VERIFIED_DONE", "PREPARED") }),
  ).toMatchObject({ kind: "handoff", reason: { code: "ORDER_REFUNDED" } });
});

test("another party's application in progress on the line stops the task", () => {
  expect(assess({ changes: [aftersalesChange([application(null, "AS-OTHER")])] })).toEqual({
    kind: "stop",
    reason: { code: "ACTIVE_AFTERSALES_BY_OTHERS", message: expect.stringContaining("AS-OTHER") },
  });
});

test("the task's own aftersales order, whose response was lost, is told by its client ref: not a conflicting application", () => {
  // Found by verification; it shows in the application list and claims one kettle.
  const ownWrite = {
    changes: [
      aftersalesChange([application("op-create")]),
      orderChange(order(), order({ returnable: 1 })),
    ],
    writeIntents: intents("VERIFIED_DONE", "PREPARED"),
  };

  expect(assess(ownWrite)).toEqual({ kind: "continue" });
  // The same record under a client ref that is not the task's is someone else's.
  expect(
    assess({ ...ownWrite, changes: [aftersalesChange([application("op-someone-else")])] }),
  ).toMatchObject({ kind: "handoff", reason: { code: "ACTIVE_AFTERSALES_BY_OTHERS" } });
});

test("the task's own claim on a line still counts as returnable for it", () => {
  const ownClaimOnly = orderChange(order({ returnable: 1 }), order({ returnable: 0 }));
  const twoKettles = { ...kettleReturn, quantity: 2 };

  expect(
    assess({
      changes: [ownClaimOnly],
      writeIntents: intents("CONFIRMED", "PREPARED").map((intent) =>
        intent.operation === "create_aftersales"
          ? { ...intent, parameters: { customerId: "C1", ...twoKettles } }
          : intent,
      ),
      confirmation: { tool: "submit_return", parameters: twoKettles },
    }),
  ).toEqual({ kind: "continue" });
});

test("less returnable than confirmed calls for reconfirmation; nothing returnable stops the task", () => {
  const twoKettles = { tool: "submit_return", parameters: { ...kettleReturn, quantity: 2 } };

  expect(
    assess({
      changes: [orderChange(order(), order({ returnable: 1 }))],
      confirmation: twoKettles,
    }),
  ).toMatchObject({ kind: "reconfirm", reason: { code: "RETURNABLE_QUANTITY_REDUCED" } });
  expect(
    assess({ changes: [orderChange(order(), order({ returnable: 0 }))], confirmation: twoKettles }),
  ).toMatchObject({ kind: "stop", reason: { code: "NOTHING_RETURNABLE" } });
});

test("a closed aftersales window stops the task", () => {
  expect(assess({ changes: [rulesChange(rules(), rules({ within: false }))] })).toMatchObject({
    kind: "stop",
    reason: { code: "AFTERSALES_WINDOW_EXPIRED" },
  });
});

test("a change to another order than the confirmed one is not the task's concern: continue", () => {
  const listed = (o2: unknown) => ({ orders: [order(), o2] });

  expect(
    assess({
      changes: [
        {
          tool: "query_order",
          parameters: {},
          before: listed(order({ id: "O2" })),
          after: listed(order({ id: "O2", status: "refunded", returnable: 0 })),
        },
      ],
    }),
  ).toEqual({ kind: "continue" });
});

test("the highest disposition any change calls for wins: stop over reconfirm", () => {
  expect(assess({ changes: [feeChanged, refunded] })).toMatchObject({
    kind: "stop",
    reason: { code: "ORDER_REFUNDED" },
  });
});

test("an aftersales order is the task's own by its client ref whatever its intent says: a lost response that used up the line, not yet verified, is no reason to stop", () => {
  // The kettle line has 1 left and the task returns it; no_verify leaves the intent UNKNOWN.
  const lastKettle = {
    changes: [
      aftersalesChange([application("op-create")]),
      orderChange(order({ returnable: 1 }), order({ returnable: 0 })),
    ],
    writeIntents: intents("UNKNOWN"),
  };

  expect(assess(lastKettle)).toEqual({ kind: "continue" });
  // Seen in effect by its client ref, it also makes a stop impossible to carry out cleanly.
  expect(assess({ ...lastKettle, changes: [...lastKettle.changes, refunded] })).toMatchObject({
    kind: "handoff",
    reason: { code: "ORDER_REFUNDED" },
  });
});

// Order O1 as read by number, with what is returnable of the kettle (L1) and the mug (L2).
function returnable(kettles: number, mugs: number, deliveredAt = "2026-11-30T00:00:00.000Z") {
  const { lines, ...rest } = order();
  const [kettle, mug] = lines;
  return {
    ...rest,
    deliveredAt,
    lines: [
      { ...kettle, returnableQuantity: kettles },
      { ...mug, returnableQuantity: mugs },
    ],
  };
}

test("before anything is confirmed, a line counts as used up only when it changed to nothing returnable", () => {
  const nothingConfirmed = { confirmation: undefined };

  expect(
    assess({ ...nothingConfirmed, changes: [orderChange(returnable(0, 1), returnable(0, 0))] }),
  ).toMatchObject({
    kind: "stop",
    reason: { code: "NOTHING_RETURNABLE", message: expect.stringContaining("L2") },
  });
  // The kettle line was used up already before; something else about the order changed.
  expect(
    assess({
      ...nothingConfirmed,
      changes: [orderChange(returnable(0, 1), returnable(0, 1, "2026-11-29T00:00:00.000Z"))],
    }),
  ).toEqual({ kind: "continue" });
});

test("before anything is confirmed, only the orders the task looked up by number are its concern", () => {
  const listed = (o2: unknown) => ({ orders: [order(), o2] });
  const refundedInList: ReadChange = {
    tool: "query_order",
    parameters: {},
    before: listed(order({ id: "O2" })),
    after: listed(order({ id: "O2", status: "refunded", returnable: 0 })),
  };

  expect(assess({ changes: [refundedInList], confirmation: undefined })).toEqual({
    kind: "continue",
  });
  expect(assess({ changes: [refunded], confirmation: undefined })).toMatchObject({
    kind: "stop",
    reason: { code: "ORDER_REFUNDED" },
  });
});
