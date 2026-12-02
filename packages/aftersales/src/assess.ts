import type {
  AssessedWrite,
  AssessInput,
  Disposition,
  ReadChange,
  ToolError,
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
// (ADR 0005): an aftersales order whose response was lost is not another party's application, and
// what the task's own writes claim of a line still counts as returnable for it.

const tookEffect: ReadonlySet<string> = new Set(["CONFIRMED", "VERIFIED_DONE"]);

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
      status: z.string(),
      clientRef: z.string().nullable(),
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

class TaskFacts {
  readonly subject: Subject | undefined;
  readonly ownRefs: ReadonlySet<string>;
  readonly anyWriteInEffect: boolean;
  private readonly createdAftersales: AssessedWrite[];

  constructor({ writeIntents, confirmation }: AssessInput) {
    const confirmed = confirmation?.tool === "submit_return" ? confirmation.parameters : undefined;
    const creating = writeIntents.find((intent) => intent.operation === "create_aftersales");
    this.subject = subjectSchema.safeParse(confirmed ?? creating?.parameters).data;
    this.ownRefs = new Set(writeIntents.map((intent) => intent.operationId));
    this.anyWriteInEffect = writeIntents.some((intent) => tookEffect.has(intent.state));
    this.createdAftersales = writeIntents.filter(
      (intent) => intent.operation === "create_aftersales" && tookEffect.has(intent.state),
    );
  }

  // Without a subject, before the customer confirmed anything, every order the task looked at
  // may be the one it is about.
  concernsOrder(orderId: string): boolean {
    return this.subject === undefined || this.subject.orderId === orderId;
  }

  concernsLine(orderId: string, lineId: string): boolean {
    return this.concernsOrder(orderId) && (this.subject?.lineId ?? lineId) === lineId;
  }

  // The quantity of the line the task's own aftersales orders claim, which the business service
  // no longer counts as returnable.
  ownClaim(orderId: string, lineId: string): number {
    return this.createdAftersales
      .map((intent) => subjectSchema.safeParse(intent.parameters).data)
      .filter((written) => written?.orderId === orderId && written.lineId === lineId)
      .reduce((sum, written) => sum + (written?.quantity ?? 0), 0);
  }

  aftersalesCreated(orderId: string): boolean {
    return this.createdAftersales.some(
      (intent) => subjectSchema.safeParse(intent.parameters).data?.orderId === orderId,
    );
  }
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
    if (!facts.concernsOrder(order.id)) {
      continue;
    }
    if (order.status === "refunded" && before.get(order.id)?.status !== "refunded") {
      findings.push(stop("ORDER_REFUNDED", `订单 ${order.id} 已退款`));
      continue;
    }
    for (const line of order.lines) {
      if (!facts.concernsLine(order.id, line.id)) {
        continue;
      }
      const returnable = line.returnableQuantity + facts.ownClaim(order.id, line.id);
      const confirmed = facts.subject?.quantity;
      if (returnable === 0) {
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
      facts.concernsLine(record.orderId, record.lineId),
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
  if (before === undefined || after === undefined || !facts.concernsOrder(after.orderId)) {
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
