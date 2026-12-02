import type {
  AssessInput,
  Disposition,
  ReadChange,
  ToolError,
  WriteIntentState,
} from "@reckon/kernel";
import { z } from "zod";

// The aftersales disposition rules (处置) for business conditions a recheck found changed. The
// highest level any change calls for wins: handoff > stop > reconfirm > continue.
// - stop: the order was refunded; another party has an application in progress on the line; the
//   aftersales window has closed; nothing on the line is returnable any more.
// - reconfirm: less is returnable than the customer confirmed, but more than nothing; the return
//   fee changed while the aftersales order is not created yet.
// - handoff: a change that calls for stop, once a write of the task has taken effect (e.g. the
//   aftersales order exists but its return shipment does not): it cannot be stopped cleanly.
// - continue: anything else, e.g. a change to another order, or the fee after the aftersales order
//   was created (ADR 0006).
// The task's own writes are told by their client ref, the operation ID they were sent with
// (ADR 0005), whatever their intents say (no_verify leaves a lost response UNKNOWN): an aftersales
// order whose response was lost is not another party's application, it counts as in effect, and
// what the task's own orders claim of a line still counts as returnable for it.
// Before the customer confirmed anything, the task's concern is the orders it looked up by number.

const inEffect: ReadonlySet<WriteIntentState> = new Set(["CONFIRMED", "VERIFIED_DONE"]);
// Aftersales orders in these statuses use up the line's returnable quantity.
const claiming: ReadonlySet<string> = new Set(["in_progress", "completed"]);

const orderView = z.looseObject({
  id: z.string(),
  status: z.string(),
  lines: z.array(z.looseObject({ id: z.string(), returnableQuantity: z.int() })),
});
type OrderView = z.output<typeof orderView>;
// query_order answers one order, or { orders } when no order was named.
const orderResult = z.union([
  orderView.transform((order) => [order]),
  z.looseObject({ orders: z.array(orderView) }).transform(({ orders }) => orders),
]);

const aftersalesResult = z.looseObject({
  aftersales: z.array(
    z.looseObject({
      id: z.string(),
      orderId: z.string(),
      lineId: z.string(),
      quantity: z.int(),
      status: z.string(),
      clientRef: z.string().nullable(),
      returnShipment: z.looseObject({ clientRef: z.string() }).nullable().optional(),
    }),
  ),
});

const rulesResult = z.looseObject({
  orderId: z.string(),
  withinReturnWindow: z.boolean(),
  returnFeeCents: z.int(),
});

// What the task is about: the return the customer confirmed, or else the one it began writing.
const subjectSchema = z.looseObject({
  orderId: z.string(),
  lineId: z.string(),
  quantity: z.int().optional(),
  returnFeeCents: z.int().optional(),
});
type Subject = z.output<typeof subjectSchema>;

type Finding = { level: "stop" | "reconfirm"; reason: ToolError };

export function assessAftersales(input: AssessInput): Disposition {
  const facts = new TaskFacts(input);
  const findings = input.changes.flatMap((change) => findingsOf(change, facts));
  const stop = findings.find((finding) => finding.level === "stop");
  if (stop !== undefined) {
    if (facts.anyWriteInEffect) {
      return {
        kind: "handoff",
        reason: {
          code: stop.reason.code,
          message: `${stop.reason.message}；本任务已有写操作生效，无法干净停止，转人工处理`,
        },
      };
    }
    return { kind: "stop", reason: stop.reason };
  }
  const reconfirm = findings.find((finding) => finding.level === "reconfirm");
  return reconfirm === undefined
    ? { kind: "continue" }
    : { kind: "reconfirm", reason: reconfirm.reason };
}

// One of the task's own aftersales orders, known to exist.
interface OwnAftersales {
  orderId: string;
  lineId: string;
  quantity: number;
}

class TaskFacts {
  readonly subject: Subject | undefined;
  readonly ownRefs: ReadonlySet<string>;
  readonly anyWriteInEffect: boolean;
  // By client ref: seen in a reread application list, or created by an intent known in effect.
  private readonly ownAftersales = new Map<string, OwnAftersales>();

  constructor({ writeIntents, confirmation, changes }: AssessInput) {
    const confirmed = confirmation?.tool === "submit_return" ? confirmation.parameters : undefined;
    const creating = writeIntents.find((intent) => intent.operation === "create_aftersales");
    this.subject = subjectSchema.safeParse(confirmed ?? creating?.parameters).data;
    this.ownRefs = new Set(writeIntents.map((intent) => intent.operationId));
    let ownShipmentSeen = false;
    for (const change of changes) {
      if (change.tool !== "query_aftersales") {
        continue;
      }
      for (const record of aftersalesResult.safeParse(change.after).data?.aftersales ?? []) {
        if (this.isOwn(record.clientRef) && claiming.has(record.status)) {
          this.ownAftersales.set(record.clientRef, record);
        }
        ownShipmentSeen ||= this.isOwn(record.returnShipment?.clientRef);
      }
    }
    for (const intent of writeIntents) {
      const written = subjectSchema.safeParse(intent.parameters).data;
      if (
        intent.operation === "create_aftersales" &&
        inEffect.has(intent.state) &&
        written !== undefined &&
        !this.ownAftersales.has(intent.operationId)
      ) {
        this.ownAftersales.set(intent.operationId, { ...written, quantity: written.quantity ?? 0 });
      }
    }
    this.anyWriteInEffect =
      ownShipmentSeen ||
      this.ownAftersales.size > 0 ||
      writeIntents.some((intent) => inEffect.has(intent.state));
  }

  isOwn(clientRef: string | null | undefined): clientRef is string {
    return typeof clientRef === "string" && this.ownRefs.has(clientRef);
  }

  // The confirmed order; before any confirmation, the one the change's read named by number.
  concernsOrder(orderId: string, change: ReadChange): boolean {
    return this.subject === undefined
      ? orderNamedBy(change) === orderId
      : this.subject.orderId === orderId;
  }

  concernsLine(orderId: string, lineId: string, change: ReadChange): boolean {
    return (
      this.concernsOrder(orderId, change) &&
      (this.subject === undefined || this.subject.lineId === lineId)
    );
  }

  // The quantity of the line the task's own aftersales orders claim, which the business service
  // no longer counts as returnable.
  ownClaim(orderId: string, lineId: string): number {
    return [...this.ownAftersales.values()]
      .filter((own) => own.orderId === orderId && own.lineId === lineId)
      .reduce((sum, own) => sum + own.quantity, 0);
  }

  aftersalesCreated(orderId: string): boolean {
    return [...this.ownAftersales.values()].some((own) => own.orderId === orderId);
  }
}

const namedOrder = z.looseObject({ orderId: z.string() });

function orderNamedBy(change: ReadChange): string | undefined {
  return namedOrder.safeParse(change.parameters).data?.orderId;
}

function findingsOf(change: ReadChange, facts: TaskFacts): Finding[] {
  switch (change.tool) {
    case "query_order":
      return orderFindings(change, facts);
    case "query_aftersales":
      return aftersalesFindings(change, facts);
    case "query_aftersales_rules":
      return rulesFindings(change, facts);
    default:
      return [];
  }
}

function orderFindings(change: ReadChange, facts: TaskFacts): Finding[] {
  const before = new Map<string, OrderView>(
    (orderResult.safeParse(change.before).data ?? []).map((order) => [order.id, order]),
  );
  const findings: Finding[] = [];
  for (const order of orderResult.safeParse(change.after).data ?? []) {
    if (!facts.concernsOrder(order.id, change)) {
      continue;
    }
    if (order.status === "refunded" && before.get(order.id)?.status !== "refunded") {
      findings.push(stop("ORDER_REFUNDED", `订单 ${order.id} 已退款`));
      continue;
    }
    const linesBefore = new Map(before.get(order.id)?.lines.map((line) => [line.id, line]));
    for (const line of order.lines) {
      if (!facts.concernsLine(order.id, line.id, change)) {
        continue;
      }
      const returnable = line.returnableQuantity + facts.ownClaim(order.id, line.id);
      const returnableBefore = linesBefore.get(line.id)?.returnableQuantity ?? 0;
      const confirmed = facts.subject?.quantity;
      // Used up by this change: a line that had nothing left before is nothing new.
      if (returnable === 0 && returnableBefore > 0) {
        findings.push(
          stop("NOTHING_RETURNABLE", `订单 ${order.id} 商品行 ${line.id} 的可退数量已降为 0`),
        );
      } else if (confirmed !== undefined && returnable < confirmed) {
        findings.push({
          level: "reconfirm",
          reason: {
            code: "RETURNABLE_QUANTITY_REDUCED",
            message: `订单 ${order.id} 商品行 ${line.id} 现在最多可退 ${returnable} 件，少于顾客确认的 ${confirmed} 件`,
          },
        });
      }
    }
  }
  return findings;
}

function aftersalesFindings(change: ReadChange, facts: TaskFacts): Finding[] {
  const before = aftersalesResult.safeParse(change.before).data?.aftersales ?? [];
  const after = aftersalesResult.safeParse(change.after).data?.aftersales ?? [];
  const inProgressBefore = new Set(
    before.filter((record) => record.status === "in_progress").map((record) => record.id),
  );
  const conflicting = after.find(
    (record) =>
      record.status === "in_progress" &&
      !inProgressBefore.has(record.id) &&
      (record.clientRef === null || !facts.ownRefs.has(record.clientRef)) &&
      facts.concernsLine(record.orderId, record.lineId, change),
  );
  return conflicting === undefined
    ? []
    : [
        stop(
          "ACTIVE_AFTERSALES_BY_OTHERS",
          `订单 ${conflicting.orderId} 商品行 ${conflicting.lineId} 已有他人提交的进行中售后申请 ${conflicting.id}`,
        ),
      ];
}

function rulesFindings(change: ReadChange, facts: TaskFacts): Finding[] {
  const before = rulesResult.safeParse(change.before).data;
  const after = rulesResult.safeParse(change.after).data;
  if (before === undefined || after === undefined || !facts.concernsOrder(after.orderId, change)) {
    return [];
  }
  if (before.withinReturnWindow && !after.withinReturnWindow) {
    return [stop("AFTERSALES_WINDOW_EXPIRED", `订单 ${after.orderId} 已超过售后期限`)];
  }
  const feeAsConfirmed = facts.subject?.returnFeeCents ?? before.returnFeeCents;
  if (
    after.returnFeeCents !== before.returnFeeCents &&
    after.returnFeeCents !== feeAsConfirmed &&
    !facts.aftersalesCreated(after.orderId)
  ) {
    return [
      {
        level: "reconfirm",
        reason: {
          code: "RETURN_FEE_CHANGED",
          message: `退货运费已从 ${feeAsConfirmed} 分变为 ${after.returnFeeCents} 分`,
        },
      },
    ];
  }
  return [];
}

function stop(code: string, message: string): Finding {
  return { level: "stop", reason: { code, message } };
}
