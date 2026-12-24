import type { AssessInput, Disposition, ReadChange, ToolError } from "@reckon/kernel";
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
type Rules = z.output<typeof rulesResult>;

const namedOrder = z.looseObject({ orderId: z.string() });

type Finding = { level: "stop" | "reconfirm"; reason: ToolError };

interface Judged {
  readonly ret: Return | undefined;
  readonly findings: readonly Finding[];
}

export function assessAftersales(input: AssessInput): Disposition {
  const returns = returnsOf(input);
  const open = returns.filter((ret) => !isSettled(ret));
  if (open.length === 0 && returns.some(({ progress }) => progress === "written_in_full")) {
    return { kind: "continue" };
  }
  const ownRefs = new Set(input.writeIntents.map((intent) => intent.operationId));
  const judged: Judged[] = (open.length === 0 ? [undefined] : open).map((ret) => ({
    ret,
    findings: input.changes.flatMap((change) => findingsOf(change, ret, ownRefs)),
  }));
  const findings = judged.flatMap((each) => each.findings);
  const stopping = findings.find(isStop);
  if (stopping !== undefined) {
    const { code, message } = stopping.reason;
    const obstacle = obstacleToStopping(judged);
    return obstacle === undefined
      ? { kind: "stop", reason: stopping.reason }
      : { kind: "handoff", reason: { code, message: `${message}；${obstacle}，转人工处理` } };
  }
  const [reconfirm] = findings;
  return reconfirm === undefined
    ? { kind: "continue" }
    : { kind: "reconfirm", reason: reconfirm.reason };
}

function isStop({ level }: Finding): boolean {
  return level === "stop";
}

function obstacleToStopping(judged: readonly Judged[]): string | undefined {
  if (judged.some(({ ret }) => ret?.progress === "half_written")) {
    return "本任务已有写操作生效，无法干净停止";
  }
  const voidsUnaffectedReturn = judged.some(
    ({ ret, findings }) => ret?.progress === "begun" && !findings.some(isStop),
  );
  return voidsUnaffectedReturn ? "停止会作废本任务中未受影响、已开始写入的另一笔退货" : undefined;
}

function concernsOrder(ret: Return | undefined, orderId: string, change: ReadChange): boolean {
  const concerned = ret?.request?.orderId ?? namedOrder.safeParse(change.parameters).data?.orderId;
  return orderId === concerned;
}

function concernsLine(
  ret: Return | undefined,
  line: { orderId: string; lineId: string },
  change: ReadChange,
): boolean {
  return (
    concernsOrder(ret, line.orderId, change) &&
    (ret?.request === undefined || ret.request.lineId === line.lineId)
  );
}

function findingsOf(
  change: ReadChange,
  ret: Return | undefined,
  ownRefs: ReadonlySet<string>,
): Finding[] {
  switch (change.tool) {
    case "query_order":
      return orderFindings(change, ret);
    case "query_aftersales":
      return aftersalesFindings(change, ret, ownRefs);
    case "query_aftersales_rules":
      return rulesFindings(change, ret);
    default:
      return [];
  }
}

function orderFindings(change: ReadChange, ret: Return | undefined): Finding[] {
  const before = new Map<string, OrderView>(
    (orderResult.safeParse(change.before).data ?? []).map((order) => [order.id, order]),
  );
  const findings: Finding[] = [];
  for (const order of orderResult.safeParse(change.after).data ?? []) {
    if (!concernsOrder(ret, order.id, change)) {
      continue;
    }
    if (order.status === "refunded" && before.get(order.id)?.status !== "refunded") {
      findings.push(stop("ORDER_REFUNDED", `订单 ${order.id} 已退款`));
      continue;
    }
    const linesBefore = new Map(before.get(order.id)?.lines.map((line) => [line.id, line]));
    for (const line of order.lines) {
      if (!concernsLine(ret, { orderId: order.id, lineId: line.id }, change)) {
        continue;
      }
      const returnable = line.returnableQuantity + (ret?.claimedQuantity ?? 0);
      const returnableBefore = linesBefore.get(line.id)?.returnableQuantity ?? 0;
      const wanted = ret?.request?.quantity;
      if (returnable === 0 && returnableBefore > 0) {
        findings.push(
          stop("NOTHING_RETURNABLE", `订单 ${order.id} 商品行 ${line.id} 的可退数量已降为 0`),
        );
      } else if (wanted !== undefined && returnable < wanted) {
        findings.push({
          level: "reconfirm",
          reason: {
            code: "RETURNABLE_QUANTITY_REDUCED",
            message: `订单 ${order.id} 商品行 ${line.id} 现在最多可退 ${returnable} 件，少于${ret?.awaitsConfirmation ? "确认请求中" : "顾客确认"}的 ${wanted} 件`,
          },
        });
      }
    }
  }
  return findings;
}

function aftersalesFindings(
  change: ReadChange,
  ret: Return | undefined,
  ownRefs: ReadonlySet<string>,
): Finding[] {
  const before = aftersalesResult.safeParse(change.before).data?.aftersales ?? [];
  const after = aftersalesResult.safeParse(change.after).data?.aftersales ?? [];
  const inProgressBefore = new Set(
    before.filter((record) => record.status === "in_progress").map((record) => record.id),
  );
  const conflicting = after.find(
    (record) =>
      record.status === "in_progress" &&
      !inProgressBefore.has(record.id) &&
      (record.clientRef === null || !ownRefs.has(record.clientRef)) &&
      concernsLine(ret, record, change),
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

function rulesFindings(change: ReadChange, ret: Return | undefined): Finding[] {
  const before = rulesResult.safeParse(change.before).data;
  const after = rulesResult.safeParse(change.after).data;
  if (before === undefined || after === undefined || !concernsOrder(ret, after.orderId, change)) {
    return [];
  }
  return [
    ...windowFindings(before, after),
    ...(ret?.progress === "half_written" ? [] : feeFindings(before, after, ret?.agreedFeeCents)),
  ];
}

function windowFindings(before: Rules, after: Rules): Finding[] {
  return before.withinReturnWindow && !after.withinReturnWindow
    ? [stop("AFTERSALES_WINDOW_EXPIRED", `订单 ${after.orderId} 已超过售后期限`)]
    : [];
}

function feeFindings(before: Rules, after: Rules, agreedFeeCents: number | undefined): Finding[] {
  const feeBefore = agreedFeeCents ?? before.returnFeeCents;
  if (after.returnFeeCents === before.returnFeeCents || after.returnFeeCents === feeBefore) {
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
