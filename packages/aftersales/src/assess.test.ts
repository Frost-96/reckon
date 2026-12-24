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

test("a finished return does not cover another one confirmed but not begun: a refund still hands the task off", () => {
  const another = { changes: [refunded], writeIntents: finishedKettle };

  expect(assess({ ...another, confirmation: confirmedMug })).toMatchObject({
    kind: "handoff",
    reason: { code: "ORDER_REFUNDED" },
  });
  expect(
    assess({
      ...another,
      confirmation: { tool: "submit_return", parameters: { ...kettleReturn, reason: "有划痕" } },
    }),
  ).toMatchObject({ kind: "handoff" });
});

test.each([
  ["PREPARED", undefined],
  ["SENT", undefined],
  ["UNKNOWN", undefined],
  ["VERIFIED_ABSENT", undefined],
  ["HANDOFF", undefined],
  ["CONFIRMED", undefined],
  ["CONFIRMED", "PREPARED"],
] as const)(
  "a finished return does not cover another one with its aftersales order %s and its shipment %s, in either order",
  (create, ship) => {
    const unfinishedMug = returnWrites("mug", mugReturn, create, ship);

    for (const writeIntents of [
      [...finishedKettle, ...unfinishedMug],
      [...unfinishedMug, ...finishedKettle],
    ]) {
      for (const confirmation of [confirmedMug, undefined]) {
        expect(assess({ changes: [refunded], writeIntents, confirmation })).toMatchObject({
          kind: "handoff",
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

test("an unanswered request beside a finished return does not make a refund or a closed window hand the task off", () => {
  for (const change of [refunded, windowClosed]) {
    expect(assess({ ...unansweredMug, changes: [change], writeIntents: finishedKettle })).toEqual({
      kind: "continue",
    });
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
  ).toMatchObject({ kind: "handoff", reason: { code: "ORDER_REFUNDED" } });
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

test("what is written next is the open confirmation, then the unexecuted request, then the unanswered one, then the unfinished intent: only its order's fee counts", () => {
  const writeIntents = [
    ...finishedKettle,
    ...returnWrites("mug", { ...mugReturn, orderId: "O-intent" }, "PREPARED"),
  ];
  const ranked = [
    { orderId: "O-confirmed", input: { confirmation: mugOn("O-confirmed") } },
    { orderId: "O-unexecuted", input: { unexecutedConfirmation: mugOn("O-unexecuted") } },
    { orderId: "O-unanswered", input: { unansweredConfirmation: mugOn("O-unanswered") } },
    { orderId: "O-intent", input: {} },
  ];

  for (const [first] of ranked.entries()) {
    const present = ranked.slice(first);
    const input = Object.assign({ confirmation: undefined }, ...present.map((next) => next.input));
    const dispositions = present.map(({ orderId }) => [
      orderId,
      assess({ ...input, writeIntents, changes: [feeRaisedOn(orderId)] }).kind,
    ]);
    expect(dispositions).toEqual(
      present.map(({ orderId }, rank) => [orderId, rank === 0 ? "reconfirm" : "continue"]),
    );
  }
});

test.each([
  ["written in full", finishedKettle],
  ["written by half", halfKettle],
  ["refused", returnWrites("kettle", kettleReturn, "REJECTED")],
  ["cancelled", returnWrites("kettle", kettleReturn, "CANCELLED")],
])(
  "a confirmed return already %s is not written next: the unexecuted request for another line is, at the fee last looked up",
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
  "a confirmed return %s stays next, though another line of its order is written: an unexecuted request waits behind it",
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

test("only an unexecuted request takes the place of a confirmed return already written: an unfinished intent for another line does not", () => {
  const writeIntents = [...finishedKettle, ...returnWrites("mug", mugReturn, "PREPARED")];

  expect(assess({ writeIntents, changes: [feeChanged] })).toEqual({ kind: "continue" });
  expect(
    assess({ writeIntents, unexecutedConfirmation: mugOn("O1"), changes: [feeChanged] }),
  ).toMatchObject(reconfirmFee);
});

test("beside a finished return, an unexecuted request for the line already returned, or one met by a refund or a closed window, still continues", () => {
  const beside = { writeIntents: finishedKettle };

  expect(
    assess({
      ...beside,
      unexecutedConfirmation: { tool: "submit_return", parameters: kettleReturn },
      changes: [feeChanged],
    }),
  ).toEqual({ kind: "continue" });
  for (const change of [refunded, windowClosed]) {
    expect(assess({ ...beside, unexecutedConfirmation: mugOn("O1"), changes: [change] })).toEqual({
      kind: "continue",
    });
  }
});
