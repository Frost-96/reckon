import { isDeepStrictEqual } from "node:util";
import type {
  AssessInput,
  ConfirmationSubject,
  Disposition,
  ReadChange,
  ToolError,
} from "@reckon/kernel";
import { z } from "zod";
import { isSettled, type Return, returnsOf } from "./returns.ts";

const orderView = z.looseObject({
  id: z.string(),
  status: z.string(),
  lines: z.array(z.looseObject({ id: z.string(), returnableQuantity: z.int() })),
});
type OrderView = z.output<typeof orderView>;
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
  if (facts.returnsWrittenInFull && facts.requestedReturn === undefined) {
    return { kind: "continue" };
  }
  const findings = input.changes.flatMap((change) =>
    facts.returnsWrittenInFull ? feeFindings(change, facts) : findingsOf(change, facts),
  );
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

function returnIn(request: ConfirmationSubject | undefined): Subject | undefined {
  return request?.tool === "submit_return"
    ? subjectSchema.safeParse(request.parameters).data
    : undefined;
}

type Line = Pick<Subject, "orderId" | "lineId">;

function isSameLine(a: Line | undefined, b: Line | undefined): boolean {
  return a !== undefined && a.orderId === b?.orderId && a.lineId === b.lineId;
}

class TaskFacts {
  readonly subject: Subject | undefined;
  readonly requestedReturn: Subject | undefined;
  readonly nextReturn: Subject | undefined;
  readonly ownRefs: ReadonlySet<string>;
  readonly anyWriteInEffect: boolean;
  readonly returnsWrittenInFull: boolean;
  private readonly returns: readonly Return[];

  constructor(input: AssessInput) {
    const { customerId, writeIntents, confirmation } = input;
    const confirmed = confirmation?.tool === "submit_return" ? confirmation.parameters : undefined;
    const returns = returnsOf(input);
    this.returns = returns;
    this.subject = subjectSchema.safeParse(confirmed ?? returns[0]?.request).data;
    const unexecutedReturn = returnIn(input.unexecutedConfirmation);
    this.requestedReturn = unexecutedReturn ?? returnIn(input.unansweredConfirmation);
    this.ownRefs = new Set(writeIntents.map((intent) => intent.operationId));
    const confirmedIsSettled = returns.some(
      ({ progress, request }) => progress !== "begun" && isSameLine(request, this.subject),
    );
    const confirmedIsNext =
      confirmed !== undefined && !(confirmedIsSettled && unexecutedReturn !== undefined);
    this.nextReturn = confirmedIsNext
      ? this.subject
      : (this.requestedReturn ??
        returns.find(({ progress }) => progress === "begun")?.request ??
        this.subject);
    this.anyWriteInEffect =
      writeIntents.some((intent) => intent.tookEffect === true) ||
      returns.some(({ claimedQuantity }) => claimedQuantity > 0);
    const confirmedReturnBegun =
      confirmed === undefined ||
      returns.some(({ aftersales }) =>
        isDeepStrictEqual(aftersales.parameters, { customerId, ...Object(confirmed) }),
      );
    this.returnsWrittenInFull =
      confirmedReturnBegun &&
      returns.some(({ progress }) => progress === "written_in_full") &&
      returns.every(isSettled);
  }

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

  ownClaim(line: Line): number {
    return this.returns
      .filter(({ request }) => isSameLine(request, line))
      .reduce((sum, { claimedQuantity }) => sum + claimedQuantity, 0);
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
      return [...windowFindings(change, facts), ...feeFindings(change, facts)];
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
      const returnable =
        line.returnableQuantity + facts.ownClaim({ orderId: order.id, lineId: line.id });
      const returnableBefore = linesBefore.get(line.id)?.returnableQuantity ?? 0;
      const confirmed = facts.subject?.quantity;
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

function windowFindings(change: ReadChange, facts: TaskFacts): Finding[] {
  const before = rulesResult.safeParse(change.before).data;
  const after = rulesResult.safeParse(change.after).data;
  if (before === undefined || after === undefined || !facts.concernsOrder(after.orderId, change)) {
    return [];
  }
  if (before.withinReturnWindow && !after.withinReturnWindow) {
    return [stop("AFTERSALES_WINDOW_EXPIRED", `订单 ${after.orderId} 已超过售后期限`)];
  }
  return [];
}

function feeFindings(change: ReadChange, facts: TaskFacts): Finding[] {
  if (change.tool !== "query_aftersales_rules") {
    return [];
  }
  const before = rulesResult.safeParse(change.before).data;
  const after = rulesResult.safeParse(change.after).data;
  if (before === undefined || after === undefined) {
    return [];
  }
  const { nextReturn, requestedReturn } = facts;
  const feeAsConfirmed = nextReturn === requestedReturn ? undefined : nextReturn?.returnFeeCents;
  const feeBefore = feeAsConfirmed ?? before.returnFeeCents;
  if (
    after.orderId !== (nextReturn?.orderId ?? orderNamedBy(change)) ||
    after.returnFeeCents === before.returnFeeCents ||
    after.returnFeeCents === feeBefore ||
    (nextReturn !== undefined && facts.ownClaim(nextReturn) > 0)
  ) {
    return [];
  }
  return [
    {
      level: "reconfirm",
      reason: {
        code: "RETURN_FEE_CHANGED",
        message: `退货运费已从 ${feeBefore} 分变为 ${after.returnFeeCents} 分`,
      },
    },
  ];
}

function stop(code: string, message: string): Finding {
  return { level: "stop", reason: { code, message } };
}
