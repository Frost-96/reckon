import {
  type AssessInput,
  type ReadChange,
  tookEffect,
  type WriteIntentState,
  type WriteIntentView,
} from "@reckon/kernel";
import { expect, test } from "vitest";
import { createAftersalesPackage } from "./index.ts";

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
    unansweredConfirmation: undefined,
    unexecutedConfirmation: undefined,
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

function written(
  operationId: string,
  operation: string,
  state: WriteIntentState,
  parameters: unknown,
): WriteIntentView {
  return {
    operationId,
    tool: "submit_return",
    operation,
    state,
    parameters,
    result: null,
    error: null,
    verification: null,
    tookEffect: tookEffect(state),
  };
}

function intents(create: WriteIntentState, ship?: WriteIntentState): WriteIntentView[] {
  const created = written("op-create", "create_aftersales", create, {
    customerId: "C1",
    ...kettleReturn,
  });
  return ship === undefined
    ? [created]
    : [
        created,
        written("op-ship", "create_return_shipment", ship, {
          customerId: "C1",
          aftersalesId: "AS-1",
        }),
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

function rulesChange(
  before: ReturnType<typeof rules>,
  after: ReturnType<typeof rules>,
): ReadChange {
  const { orderId } = after;
  return { tool: "query_aftersales_rules", parameters: { orderId }, before, after };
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
  const ownWrite = {
    changes: [
      aftersalesChange([application("op-create")]),
      orderChange(order(), order({ returnable: 1 })),
    ],
    writeIntents: intents("VERIFIED_DONE", "PREPARED"),
  };

  expect(assess(ownWrite)).toEqual({ kind: "continue" });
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
  const lastKettle = {
    changes: [
      aftersalesChange([application("op-create")]),
      orderChange(order({ returnable: 1 }), order({ returnable: 0 })),
    ],
    writeIntents: intents("UNKNOWN"),
  };

  expect(assess(lastKettle)).toEqual({ kind: "continue" });
  expect(assess({ ...lastKettle, changes: [...lastKettle.changes, refunded] })).toMatchObject({
    kind: "handoff",
    reason: { code: "ORDER_REFUNDED" },
  });
});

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

const mugReturn = { ...kettleReturn, lineId: "L2" };

function returnWrites(
  name: string,
  request: typeof kettleReturn,
  create: WriteIntentState,
  ship?: WriteIntentState,
): WriteIntentView[] {
  const created = written(`${name}-create`, "create_aftersales", create, {
    customerId: "C1",
    ...request,
  });
  const aftersales = {
    ...created,
    result: created.tookEffect === true ? { id: `AS-${name}` } : null,
  };
  return ship === undefined
    ? [aftersales]
    : [
        aftersales,
        written(`${name}-ship`, "create_return_shipment", ship, {
          customerId: "C1",
          aftersalesId: `AS-${name}`,
        }),
      ];
}

const finishedKettle = returnWrites("kettle", kettleReturn, "CONFIRMED", "CONFIRMED");
const confirmedMug = { tool: "submit_return", parameters: mugReturn };
const windowClosed = rulesChange(rules(), rules({ within: false }));
const claimedByOthers = aftersalesChange([application(null, "AS-OTHER")]);
const stopping = [
  [refunded, "ORDER_REFUNDED"],
  [windowClosed, "AFTERSALES_WINDOW_EXPIRED"],
] as const;

test.each([
  ["a refunded order", refunded],
  ["a closed aftersales window", windowClosed],
  ["another party's application", claimedByOthers],
  ["a changed return fee", feeChanged],
])("%s does not affect a return that is written in full: continue", (_change, change) => {
  expect(assess({ changes: [change], writeIntents: finishedKettle })).toEqual({ kind: "continue" });
  expect(
    assess({ changes: [change], writeIntents: finishedKettle, confirmation: undefined }),
  ).toEqual({ kind: "continue" });
});

test("a return whose shipment was found by verification is written in full", () => {
  expect(
    assess({
      changes: [refunded],
      writeIntents: returnWrites("kettle", kettleReturn, "VERIFIED_DONE", "VERIFIED_DONE"),
    }),
  ).toEqual({ kind: "continue" });
});

test.each([
  undefined,
  "PREPARED",
  "SENT",
  "UNKNOWN",
  "VERIFIED_ABSENT",
  "REJECTED",
  "CANCELLED",
  "HANDOFF",
] as const)(
  "an aftersales order in effect with its shipment %s is half a return: a refund hands it off",
  (ship) => {
    expect(
      assess({
        changes: [refunded],
        writeIntents: returnWrites("kettle", kettleReturn, "CONFIRMED", ship),
      }),
    ).toMatchObject({ kind: "handoff", reason: { code: "ORDER_REFUNDED" } });
  },
);

test.each(["CONFIRMED", "UNKNOWN"] as const)(
  "a shipment whose response was lost counts once the business service shows it on the task's own aftersales order, itself %s",
  (create) => {
    const shown = (shipmentRef: string | null) => ({
      ...application("kettle-create", "AS-kettle"),
      returnShipment: shipmentRef === null ? null : { id: "RS-1", clientRef: shipmentRef },
    });
    const lostShipment = (shipmentRef: string | null) =>
      assess({
        changes: [refunded, aftersalesChange([shown(shipmentRef)])],
        writeIntents: returnWrites("kettle", kettleReturn, create, "UNKNOWN"),
      });

    expect(lostShipment("kettle-ship")).toEqual({ kind: "continue" });
    expect(lostShipment(null)).toMatchObject({ kind: "handoff" });
    expect(lostShipment("someone-else")).toMatchObject({ kind: "handoff" });
  },
);

test("a refund stops another return confirmed but not begun beside a finished one; the finished line confirmed again for another reason is no other return", () => {
  const another = { changes: [refunded], writeIntents: finishedKettle };

  expect(assess({ ...another, confirmation: confirmedMug })).toEqual({
    kind: "stop",
    reason: { code: "ORDER_REFUNDED", message: "订单 O1 已退款" },
  });
  expect(
    assess({
      ...another,
      confirmation: { tool: "submit_return", parameters: { ...kettleReturn, reason: "有划痕" } },
    }),
  ).toEqual({ kind: "continue" });
});

test.each([
  ["PREPARED", undefined, "stop"],
  ["SENT", undefined, "stop"],
  ["UNKNOWN", undefined, "stop"],
  ["VERIFIED_ABSENT", undefined, "stop"],
  ["HANDOFF", undefined, "stop"],
  ["CONFIRMED", undefined, "handoff"],
  ["CONFIRMED", "PREPARED", "handoff"],
] as const)(
  "a finished return does not cover another one with its aftersales order %s and its shipment %s, in either order: a refund calls for %s",
  (create, ship, kind) => {
    const unfinishedMug = returnWrites("mug", mugReturn, create, ship);

    for (const writeIntents of [
      [...finishedKettle, ...unfinishedMug],
      [...unfinishedMug, ...finishedKettle],
    ]) {
      for (const confirmation of [confirmedMug, undefined]) {
        expect(assess({ changes: [refunded], writeIntents, confirmation })).toMatchObject({
          kind,
          reason: { code: "ORDER_REFUNDED" },
        });
      }
    }
  },
);

test("nothing is left to write once every return is either written in full or refused for good", () => {
  for (const mug of [
    returnWrites("mug", mugReturn, "CONFIRMED", "CONFIRMED"),
    returnWrites("mug", mugReturn, "REJECTED"),
    returnWrites("mug", mugReturn, "CANCELLED"),
  ]) {
    expect(
      assess({
        changes: [refunded],
        writeIntents: [...finishedKettle, ...mug],
        confirmation: confirmedMug,
      }),
    ).toEqual({ kind: "continue" });
  }
});

test("a finished return on one order leaves a fee change on another confirmed order to be reconfirmed", () => {
  const onAnotherOrder = { ...kettleReturn, orderId: "O2" };
  const inO2 = (fee: number) => ({ ...rules({ fee }), orderId: "O2" });

  expect(
    assess({
      changes: [rulesChange(inO2(800), inO2(1200))],
      writeIntents: finishedKettle,
      confirmation: { tool: "submit_return", parameters: onAnotherOrder },
    }),
  ).toMatchObject({ kind: "reconfirm", reason: { code: "RETURN_FEE_CHANGED" } });
});

const halfKettle = returnWrites("kettle", kettleReturn, "CONFIRMED", "REJECTED");
const reconfirmFee = { kind: "reconfirm", reason: { code: "RETURN_FEE_CHANGED" } };

test.each([
  ["written in full", finishedKettle],
  ["written by half", halfKettle],
])(
  "a return %s leaves a fee change on another line of the order to be reconfirmed",
  (_, kettle) => {
    for (const mug of [
      [],
      returnWrites("mug", mugReturn, "PREPARED"),
      returnWrites("mug", mugReturn, "VERIFIED_ABSENT"),
    ]) {
      expect(
        assess({
          changes: [feeChanged],
          writeIntents: [...kettle, ...mug],
          confirmation: confirmedMug,
        }),
      ).toMatchObject(reconfirmFee);
    }
    expect(
      assess({
        changes: [feeChanged],
        writeIntents: [...kettle, ...returnWrites("mug", mugReturn, "CONFIRMED")],
        confirmation: confirmedMug,
      }),
    ).toEqual({ kind: "continue" });
  },
);

test("a mug whose confirmation an earlier recheck voided is still to be written: another fee change is reconfirmed too", () => {
  expect(
    assess({
      changes: [feeChanged],
      writeIntents: [...finishedKettle, ...returnWrites("mug", mugReturn, "PREPARED")],
      confirmation: undefined,
    }),
  ).toMatchObject(reconfirmFee);
});

const unansweredMug = { confirmation: undefined, unansweredConfirmation: confirmedMug };

test.each([
  ["written in full", finishedKettle],
  ["written by half", halfKettle],
])(
  "beside a return %s, an unanswered confirmation request is asked again at the changed fee",
  (_, writeIntents) => {
    expect(assess({ ...unansweredMug, changes: [feeChanged], writeIntents })).toMatchObject(
      reconfirmFee,
    );
  },
);

test("an unanswered request is held to the fee last looked up, never to the one an earlier return was confirmed at", () => {
  expect(
    assess({
      confirmation: undefined,
      unansweredConfirmation: {
        tool: "submit_return",
        parameters: { ...mugReturn, returnFeeCents: 1200 },
      },
      changes: [rulesChange(rules({ fee: 1200 }), rules({ fee: 800 }))],
      writeIntents: finishedKettle,
    }),
  ).toEqual({
    kind: "reconfirm",
    reason: { code: "RETURN_FEE_CHANGED", message: "退货运费已从 1200 分变为 800 分" },
  });
});

test("an unanswered request on another order is asked again when that order's fee changes, and only then", () => {
  const onAnotherOrder = { ...mugReturn, orderId: "O2" };
  const inO2 = (fee: number) => ({ ...rules({ fee }), orderId: "O2" });
  const unanswered = {
    confirmation: undefined,
    unansweredConfirmation: { tool: "submit_return", parameters: onAnotherOrder },
  };

  for (const writeIntents of [finishedKettle, halfKettle]) {
    expect(
      assess({ ...unanswered, changes: [rulesChange(inO2(800), inO2(1200))], writeIntents }),
    ).toMatchObject(reconfirmFee);
    expect(assess({ ...unanswered, changes: [feeChanged], writeIntents })).toEqual({
      kind: "continue",
    });
  }
});

test("an unanswered request to return the line already returned is no other return: continue", () => {
  expect(
    assess({
      confirmation: undefined,
      unansweredConfirmation: { tool: "submit_return", parameters: kettleReturn },
      changes: [feeChanged],
      writeIntents: finishedKettle,
    }),
  ).toEqual({ kind: "continue" });
});

test("an unanswered request beside a finished return is stopped by a refund or a closed window", () => {
  for (const [change, code] of stopping) {
    expect(
      assess({ ...unansweredMug, changes: [change], writeIntents: finishedKettle }),
    ).toMatchObject({ kind: "stop", reason: { code } });
  }
});

test("a fee back at the one the customer confirmed for another line asks nothing again", () => {
  expect(
    assess({
      changes: [rulesChange(rules({ fee: 1200 }), rules({ fee: 800 }))],
      writeIntents: finishedKettle,
      confirmation: confirmedMug,
    }),
  ).toEqual({ kind: "continue" });
});

test("a refund still outranks a changed fee when another line is confirmed", () => {
  expect(
    assess({
      changes: [feeChanged, refunded],
      writeIntents: finishedKettle,
      confirmation: confirmedMug,
    }),
  ).toMatchObject({ kind: "stop", reason: { code: "ORDER_REFUNDED" } });
});

test("a refused mug is never written, so a fee change beside a finished kettle asks nothing again", () => {
  expect(
    assess({
      changes: [feeChanged],
      writeIntents: [...finishedKettle, ...returnWrites("mug", mugReturn, "REJECTED")],
      confirmation: confirmedMug,
    }),
  ).toEqual({ kind: "continue" });
});

test("a fee back at the one in an unanswered request is still a change: the customer agreed to none, and the model last saw the other", () => {
  expect(
    assess({
      ...unansweredMug,
      changes: [rulesChange(rules({ fee: 1200 }), rules({ fee: 800 }))],
      writeIntents: finishedKettle,
    }),
  ).toMatchObject(reconfirmFee);
});

const mugOn = (orderId: string, returnFeeCents = 800) => ({
  tool: "submit_return",
  parameters: { ...mugReturn, orderId, returnFeeCents },
});
const feeRaisedOn = (orderId: string) =>
  rulesChange({ ...rules(), orderId }, { ...rules({ fee: 1200 }), orderId });

test("a fee change is reconfirmed on the order of every open return: confirmed, unexecuted, unanswered, or begun with its confirmation voided", () => {
  const open = {
    confirmation: mugOn("O-confirmed"),
    unexecutedConfirmation: mugOn("O-unexecuted"),
    unansweredConfirmation: mugOn("O-unanswered"),
    writeIntents: [
      ...finishedKettle,
      ...returnWrites("mug", { ...mugReturn, orderId: "O-begun" }, "PREPARED"),
    ],
  };

  for (const orderId of ["O-confirmed", "O-unexecuted", "O-unanswered", "O-begun"]) {
    expect(assess({ ...open, changes: [feeRaisedOn(orderId)] })).toMatchObject(reconfirmFee);
  }
  expect(assess({ ...open, changes: [feeRaisedOn("O1")] })).toEqual({ kind: "continue" });
});

test.each([
  ["written in full", finishedKettle],
  ["written by half", halfKettle],
  ["refused", returnWrites("kettle", kettleReturn, "REJECTED")],
  ["cancelled", returnWrites("kettle", kettleReturn, "CANCELLED")],
])(
  "beside a confirmed return already %s, an unexecuted request for another line is held to the fee last looked up",
  (_, writeIntents) => {
    const unexecutedMug = { writeIntents, unexecutedConfirmation: mugOn("O1") };

    expect(assess({ ...unexecutedMug, changes: [feeChanged] })).toMatchObject(reconfirmFee);
    expect(
      assess({
        ...unexecutedMug,
        unexecutedConfirmation: mugOn("O1", 1200),
        changes: [rulesChange(rules({ fee: 1200 }), rules({ fee: 800 }))],
      }),
    ).toEqual({
      kind: "reconfirm",
      reason: { code: "RETURN_FEE_CHANGED", message: "退货运费已从 1200 分变为 800 分" },
    });
  },
);

test.each([
  ["not begun", []],
  ["begun but unwritten", returnWrites("mug", mugReturn, "PREPARED")],
])(
  "a confirmed return %s is still judged beside an unexecuted request on another order, though another line of its own order is written",
  (_, mug) => {
    const input = {
      writeIntents: [...finishedKettle, ...mug],
      confirmation: confirmedMug,
      unexecutedConfirmation: mugOn("O2"),
    };

    expect(assess({ ...input, changes: [feeRaisedOn("O1")] })).toMatchObject(reconfirmFee);
  },
);

test("a confirmed return on another order is no more settled by the same line number being written on this one", () => {
  expect(
    assess({
      writeIntents: finishedKettle,
      confirmation: { tool: "submit_return", parameters: { ...kettleReturn, orderId: "O2" } },
      unexecutedConfirmation: mugOn("O1"),
      changes: [feeRaisedOn("O2")],
    }),
  ).toMatchObject(reconfirmFee);
});

test("beside a confirmed return already written, one begun with its confirmation voided is judged too, with or without an unexecuted request for it", () => {
  const writeIntents = [...finishedKettle, ...returnWrites("mug", mugReturn, "PREPARED")];

  expect(assess({ writeIntents, changes: [feeChanged] })).toMatchObject(reconfirmFee);
  expect(
    assess({ writeIntents, unexecutedConfirmation: mugOn("O1"), changes: [feeChanged] }),
  ).toMatchObject(reconfirmFee);
});

test("beside a finished return, an unexecuted request for the line already returned is no other return, and one for another line is stopped by a refund or a closed window", () => {
  const beside = { writeIntents: finishedKettle };

  expect(
    assess({
      ...beside,
      unexecutedConfirmation: { tool: "submit_return", parameters: kettleReturn },
      changes: [feeChanged],
    }),
  ).toEqual({ kind: "continue" });
  for (const [change, code] of stopping) {
    expect(
      assess({ ...beside, unexecutedConfirmation: mugOn("O1"), changes: [change] }),
    ).toMatchObject({ kind: "stop", reason: { code } });
  }
});

const lamp = { ...kettleReturn, orderId: "O2" };
const asked = (parameters: typeof kettleReturn) => ({ tool: "submit_return", parameters });
const refundIn = (parameters: { orderId?: string }): ReadChange => {
  const shown = (o2: ReturnType<typeof order>) =>
    parameters.orderId === undefined ? { orders: [order(), o2] } : o2;
  return {
    tool: "query_order",
    parameters,
    before: shown(order({ id: "O2" })),
    after: shown(order({ id: "O2", status: "refunded", returnable: 0 })),
  };
};
const lampRefunded = refundIn({ orderId: "O2" });
const lampRefundedInList = refundIn({});
const kettleOnlyRequested = {
  confirmation: undefined,
  unexecutedConfirmation: asked(kettleReturn),
};
const listing = (change: ReadChange): ReadChange => ({
  tool: change.tool,
  parameters: {},
  before: { orders: [change.before] },
  after: { orders: [change.after] },
});

const requests = ["unexecutedConfirmation", "unansweredConfirmation"] as const;

test.each(requests)(
  "with nothing confirmed, %s is judged on its own order and line, though the model never named the order in a lookup",
  (request) => {
    const requested = { confirmation: undefined, [request]: asked(lamp) };
    const claimed = { ...application(null, "AS-OTHER"), orderId: "O2" };
    const nothingLeft = listing(
      orderChange(order({ id: "O2" }), order({ id: "O2", returnable: 0 })),
    );
    const applications: ReadChange = {
      ...aftersalesChange([{ ...claimed, lineId: "L2", id: "AS-MUG" }, claimed]),
      parameters: {},
    };

    for (const [change, reason] of [
      [lampRefundedInList, { code: "ORDER_REFUNDED", message: "订单 O2 已退款" }],
      [nothingLeft, { code: "NOTHING_RETURNABLE" }],
      [
        applications,
        { code: "ACTIVE_AFTERSALES_BY_OTHERS", message: expect.stringContaining("AS-OTHER") },
      ],
    ] as const) {
      expect(assess({ ...requested, changes: [change] })).toMatchObject({ kind: "stop", reason });
    }
  },
);

test.each(["REJECTED", "CANCELLED"] as const)(
  "a return %s is judged no more: the request for another order answers for its own refund, not for the refused return's",
  (state) => {
    const beside = {
      writeIntents: returnWrites("kettle", kettleReturn, state),
      unexecutedConfirmation: asked(lamp),
    };

    for (const confirmation of [asked(kettleReturn), undefined]) {
      expect(assess({ ...beside, confirmation, changes: [lampRefunded] })).toMatchObject({
        kind: "stop",
        reason: { code: "ORDER_REFUNDED" },
      });
      expect(assess({ ...beside, confirmation, changes: [refunded] })).toEqual({
        kind: "continue",
      });
    }
  },
);

const oneLeft = orderChange(order(), order({ returnable: 1 }));

test.each(requests)(
  "a quantity in %s beyond what is left is asked again, without saying that the customer confirmed it",
  (request) => {
    const two = asked({ ...kettleReturn, quantity: 2 });
    const reduced = {
      kind: "reconfirm",
      reason: {
        code: "RETURNABLE_QUANTITY_REDUCED",
        message: "订单 O1 商品行 L1 现在最多可退 1 件，少于确认请求中的 2 件",
      },
    };

    for (const writeIntents of [[], returnWrites("kettle", kettleReturn, "PREPARED")]) {
      expect(
        assess({ confirmation: undefined, [request]: two, writeIntents, changes: [oneLeft] }),
      ).toEqual(reduced);
      expect(
        assess({
          confirmation: undefined,
          [request]: asked(kettleReturn),
          writeIntents,
          changes: [oneLeft],
        }),
      ).toEqual({ kind: "continue" });
    }
  },
);

test("a quantity the customer did confirm is said to be, also once the confirmation is voided", () => {
  const two = { ...kettleReturn, quantity: 2 };
  const message = "订单 O1 商品行 L1 现在最多可退 1 件，少于顾客确认的 2 件";

  expect(assess({ confirmation: asked(two), changes: [oneLeft] })).toMatchObject({
    kind: "reconfirm",
    reason: { message },
  });
  expect(
    assess({
      confirmation: undefined,
      writeIntents: returnWrites("kettle", two, "PREPARED"),
      changes: [oneLeft],
    }),
  ).toMatchObject({ kind: "reconfirm", reason: { message } });
});

test("a confirmed return and an unexecuted request for another order are both judged", () => {
  const both = { confirmation: asked(kettleReturn), unexecutedConfirmation: asked(lamp) };

  for (const orderId of ["O1", "O2"]) {
    expect(assess({ ...both, changes: [feeRaisedOn(orderId)] })).toMatchObject(reconfirmFee);
  }
  for (const change of [refunded, lampRefunded]) {
    expect(assess({ ...both, changes: [change] })).toMatchObject({
      kind: "stop",
      reason: { code: "ORDER_REFUNDED" },
    });
    expect(
      assess({ ...both, changes: [feeRaisedOn("O1"), feeRaisedOn("O2"), change] }),
    ).toMatchObject({ kind: "stop", reason: { code: "ORDER_REFUNDED" } });
  }
});

const feeBack = rulesChange(rules({ fee: 1200 }), rules({ fee: 800 }));
const feeWentBack = {
  kind: "reconfirm",
  reason: { code: "RETURN_FEE_CHANGED", message: "退货运费已从 1200 分变为 800 分" },
};

test("a line confirmed at one fee and requested again at another is held to the fee last looked up: back at the confirmed fee, the request is out of date", () => {
  for (const writeIntents of [[], returnWrites("kettle", kettleReturn, "PREPARED")]) {
    expect(
      assess({
        confirmation: asked(kettleReturn),
        unexecutedConfirmation: asked({ ...kettleReturn, returnFeeCents: 1200 }),
        writeIntents,
        changes: [feeBack],
      }),
    ).toEqual(feeWentBack);
  }
});

test.each(["PREPARED", "VERIFIED_ABSENT", "SENT", "UNKNOWN"] as const)(
  "a voided confirmation agrees to no fee: with the aftersales order %s at the old one, the model last saw the other",
  (create) => {
    const writeIntents = returnWrites("kettle", kettleReturn, create);

    expect(assess({ confirmation: undefined, writeIntents, changes: [feeBack] })).toEqual(
      feeWentBack,
    );
    expect(assess({ writeIntents, changes: [feeBack] })).toEqual({ kind: "continue" });
  },
);

test("the terms of a return are the latest: the unexecuted request's, then the confirmed, then the unanswered request's, then the intent's", () => {
  const at = (quantity: number) => ({ ...kettleReturn, quantity });
  const latestFirst = [
    { unexecutedConfirmation: asked(at(5)) },
    { confirmation: asked(at(4)) },
    { unansweredConfirmation: asked(at(3)) },
    { writeIntents: returnWrites("kettle", at(2), "PREPARED") },
  ];
  const oneOfFive = orderChange(order({ returnable: 5 }), order({ returnable: 1 }));

  expect(
    latestFirst.map((_, first) =>
      assess(
        Object.assign(
          { confirmation: undefined, changes: [oneOfFive] },
          ...latestFirst.slice(first),
        ),
      ),
    ),
  ).toMatchObject(
    [
      "少于确认请求中的 5 件",
      "少于顾客确认的 4 件",
      "少于确认请求中的 3 件",
      "少于顾客确认的 2 件",
    ].map((message) => ({
      kind: "reconfirm",
      reason: { message: expect.stringContaining(message) },
    })),
  );
});

test("a quantity the customer confirmed counts no more once a later request asks for less of the line", () => {
  const less = {
    confirmation: asked({ ...kettleReturn, quantity: 2 }),
    unexecutedConfirmation: asked(kettleReturn),
  };

  for (const writeIntents of [[], returnWrites("kettle", kettleReturn, "PREPARED")]) {
    expect(assess({ ...less, writeIntents, changes: [oneLeft] })).toEqual({ kind: "continue" });
  }
});

test("once its aftersales order is in effect, a return is held to what was written, not to a later request for the line", () => {
  const two = asked({ ...kettleReturn, quantity: 2, returnFeeCents: 1200 });
  const lastOneGone = orderChange(order({ returnable: 1 }), order({ returnable: 0 }));

  for (const later of [{ confirmation: two }, { unexecutedConfirmation: two }]) {
    for (const change of [lastOneGone, feeChanged, feeBack]) {
      expect(assess({ ...later, writeIntents: halfKettle, changes: [change] })).toEqual({
        kind: "continue",
      });
    }
  }
});

test("when every return is refused, as before any is requested, only the orders looked up by number are of concern", () => {
  const writeIntents = returnWrites("kettle", kettleReturn, "REJECTED");
  const refundedInList = listing(refunded);

  for (const confirmation of [asked(kettleReturn), undefined]) {
    const refused = { writeIntents, confirmation };
    for (const change of [refunded, lampRefunded]) {
      expect(assess({ ...refused, changes: [change] })).toEqual({
        kind: "stop",
        reason: { code: "ORDER_REFUNDED", message: expect.any(String) },
      });
    }
    for (const change of [refundedInList, lampRefundedInList]) {
      expect(assess({ ...refused, changes: [change] })).toEqual({ kind: "continue" });
    }
    expect(assess({ ...refused, changes: [feeRaisedOn("O2")] })).toMatchObject(reconfirmFee);
  }
});

const besideLamp = [
  ["requested", { unexecutedConfirmation: asked(lamp) }],
  ["confirmed", { confirmation: asked(lamp) }],
] as const;

test.each(besideLamp)(
  "a refund that concerns only the return %s hands the task off beside one written by half",
  (_, lampAsked) => {
    expect(
      assess({
        confirmation: undefined,
        ...lampAsked,
        writeIntents: halfKettle,
        changes: [lampRefunded],
      }),
    ).toEqual({
      kind: "handoff",
      reason: {
        code: "ORDER_REFUNDED",
        message: "订单 O2 已退款；本任务已有写操作生效，无法干净停止，转人工处理",
      },
    });
  },
);

test.each(
  besideLamp.flatMap(([, lampAsked]) =>
    (["PREPARED", "VERIFIED_ABSENT", "SENT", "UNKNOWN"] as const).map((create) => ({
      create,
      lampAsked,
    })),
  ),
)(
  "stopping would void an unaffected return whose aftersales order is $create: the task is handed off, without claiming that a write took effect",
  ({ create, lampAsked }) => {
    const begun = {
      confirmation: undefined,
      ...lampAsked,
      writeIntents: returnWrites("kettle", kettleReturn, create),
    };
    const handedOff = {
      kind: "handoff",
      reason: {
        code: "ORDER_REFUNDED",
        message: "订单 O2 已退款；停止会作废本任务中未受影响、已开始写入的另一笔退货，转人工处理",
      },
    };

    expect(assess({ ...begun, changes: [lampRefunded] })).toEqual(handedOff);
    expect(assess({ ...begun, changes: [feeChanged, lampRefunded] })).toEqual(handedOff);
    expect(
      assess({
        ...begun,
        writeIntents: [
          ...returnWrites("mug", mugReturn, "CONFIRMED", "CONFIRMED"),
          ...begun.writeIntents,
        ],
        changes: [lampRefunded],
      }),
    ).toEqual(handedOff);
  },
);

test("stopping voids nothing unaffected when the other return is confirmed but not begun, or is refunded as well: the task stops", () => {
  const stopped = { kind: "stop", reason: { code: "ORDER_REFUNDED" } };

  expect(assess({ unexecutedConfirmation: asked(lamp), changes: [lampRefunded] })).toMatchObject(
    stopped,
  );
  expect(
    assess({
      confirmation: asked(lamp),
      writeIntents: returnWrites("kettle", kettleReturn, "PREPARED"),
      changes: [refunded, lampRefunded],
    }),
  ).toMatchObject(stopped);
});

test.each(["REJECTED", "CANCELLED"] as const)(
  "a return whose intent is %s is still written as far as the business service shows it",
  (state) => {
    const shownAs = (returnShipment: unknown) => ({
      writeIntents: returnWrites("kettle", kettleReturn, state, "UNKNOWN"),
      changes: [
        aftersalesChange([{ ...application("kettle-create", "AS-kettle"), returnShipment }]),
        refunded,
      ],
    });

    expect(assess(shownAs(null))).toEqual({
      kind: "handoff",
      reason: {
        code: "ORDER_REFUNDED",
        message: "订单 O1 已退款；本任务已有写操作生效，无法干净停止，转人工处理",
      },
    });
    expect(assess(shownAs({ id: "RS-1", clientRef: "kettle-ship" }))).toEqual({
      kind: "continue",
    });
  },
);

test.each(["SENT", "UNKNOWN", "HANDOFF"] as const)(
  "an aftersales order whose outcome is %s and which the business service does not show claims nothing",
  (create) => {
    const two = { ...kettleReturn, quantity: 2 };
    const writeIntents = returnWrites("kettle", two, create);

    expect(assess({ confirmation: asked(two), writeIntents, changes: [refunded] })).toMatchObject({
      kind: "stop",
      reason: { code: "ORDER_REFUNDED" },
    });
    expect(assess({ confirmation: asked(two), writeIntents, changes: [oneLeft] })).toMatchObject({
      kind: "reconfirm",
      reason: { code: "RETURNABLE_QUANTITY_REDUCED" },
    });
  },
);

test.each([
  ["in_progress", "kettle-create", "handoff"],
  ["completed", "kettle-create", "handoff"],
  ["closed", "kettle-create", "stop"],
  ["completed", "someone-else", "stop"],
  ["completed", null, "stop"],
] as const)(
  "with the outcome unknown, an aftersales order shown as %s under client ref %s makes a refund call for %s",
  (status, clientRef, kind) => {
    expect(
      assess({
        writeIntents: returnWrites("kettle", kettleReturn, "UNKNOWN"),
        changes: [aftersalesChange([{ ...application(clientRef), status }]), refunded],
      }),
    ).toMatchObject({ kind, reason: { code: "ORDER_REFUNDED" } });
  },
);

test("a return claims the quantity the business service shows, before the one in its intent, and the last of several aftersales orders under its client ref", () => {
  const two = { ...kettleReturn, quantity: 2 };
  const claiming = (...quantities: number[]) =>
    assess({
      confirmation: asked(two),
      writeIntents: returnWrites("kettle", two, "CONFIRMED", "PREPARED"),
      changes: [
        aftersalesChange(
          quantities.map((quantity, index) => ({
            ...application("kettle-create", `AS-${index}`),
            quantity,
          })),
        ),
        orderChange(order(), order({ returnable: 0 })),
      ],
    });
  const onlyOne = {
    kind: "reconfirm",
    reason: { message: "订单 O1 商品行 L1 现在最多可退 1 件，少于顾客确认的 2 件" },
  };

  expect(claiming()).toEqual({ kind: "continue" });
  expect(claiming(1)).toMatchObject(onlyOne);
  expect(claiming(2, 1)).toMatchObject(onlyOne);
  expect(claiming(1, 2)).toEqual({ kind: "continue" });
});

test("the shipment that finishes a return is the one of its aftersales order: by the id in its intent's result, else of the last one under its client ref", () => {
  const finished = {
    ...application("kettle-create", "AS-kettle"),
    returnShipment: { clientRef: "kettle-ship" },
  };
  const duplicate = application("kettle-create", "AS-duplicate");
  const refundWith = (create: WriteIntentState, shown: unknown[]) =>
    assess({
      writeIntents: returnWrites("kettle", kettleReturn, create, "UNKNOWN"),
      changes: [aftersalesChange(shown), refunded],
    }).kind;

  expect(refundWith("CONFIRMED", [finished, duplicate])).toBe("continue");
  expect(refundWith("UNKNOWN", [finished, duplicate])).toBe("handoff");
  expect(refundWith("UNKNOWN", [duplicate, finished])).toBe("continue");
});

test("changes that concern no open return leave a request to go out as decided: continue", () => {
  const unrelated: [string, ReadChange][] = [
    ["another order refunded", lampRefunded],
    ["another order refunded, in the list", lampRefundedInList],
    ["another order's fee", feeRaisedOn("O2")],
    [
      "another order's window",
      rulesChange({ ...rules(), orderId: "O2" }, { ...rules({ within: false }), orderId: "O2" }),
    ],
    ["another line used up", orderChange(returnable(2, 1), returnable(2, 0))],
    ["enough still left", oneLeft],
    [
      "nothing but the delivery time",
      orderChange(order(), returnable(2, 1, "2026-11-29T00:00:00.000Z")),
    ],
    [
      "another party's application on another line",
      aftersalesChange([{ ...application(null, "AS-OTHER"), lineId: "L2" }]),
    ],
    [
      "another party's application on the same line number of another order",
      aftersalesChange([{ ...application(null, "AS-OTHER"), orderId: "O2" }]),
    ],
    [
      "another party's application that was closed",
      aftersalesChange([{ ...application(null, "AS-OTHER"), status: "closed" }]),
    ],
  ];

  for (const input of [
    kettleOnlyRequested,
    { confirmation: undefined, unansweredConfirmation: asked(kettleReturn) },
    { confirmation: asked(kettleReturn) },
    { ...kettleOnlyRequested, writeIntents: returnWrites("lamp", lamp, "REJECTED") },
    { ...kettleOnlyRequested, writeIntents: returnWrites("lamp", lamp, "CONFIRMED", "CONFIRMED") },
  ]) {
    expect(
      unrelated.map(([change, read]) => [change, assess({ ...input, changes: [read] })]),
    ).toEqual(unrelated.map(([change]) => [change, { kind: "continue" }]));
  }
});

test("what the last lookup already showed is no news, whatever else changed: continue", () => {
  const deliveredLater = "2026-11-29T00:00:00.000Z";
  const others = application(null, "AS-OTHER");
  const { before: _none, ...applications } = aftersalesChange([others]);
  const expired = rules({ within: false });
  const alreadyShown: [string, ReadChange][] = [
    [
      "the refund",
      orderChange(order({ status: "refunded" }), {
        ...order({ status: "refunded" }),
        deliveredAt: deliveredLater,
      }),
    ],
    [
      "another party's application",
      { ...applications, before: { aftersales: [{ ...others, reason: "尺寸不合适" }] } },
    ],
    ["the closed window", rulesChange(expired, { ...expired, returnWindowDays: 5 })],
    [
      "a fee other than the confirmed one",
      rulesChange(rules({ fee: 1200 }), { ...rules({ fee: 1200 }), returnWindowDays: 5 }),
    ],
  ];

  expect(alreadyShown.map(([what, change]) => [what, assess({ changes: [change] })])).toEqual(
    alreadyShown.map(([what]) => [what, { kind: "continue" }]),
  );
  expect(
    assess({
      changes: [{ ...applications, before: { aftersales: [{ ...others, status: "closed" }] } }],
    }),
  ).toMatchObject({ kind: "stop", reason: { code: "ACTIVE_AFTERSALES_BY_OTHERS" } });
});
