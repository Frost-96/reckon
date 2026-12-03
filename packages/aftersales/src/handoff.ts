import type { HandoffSituation, HandoffWriteIntent } from "@reckon/kernel";
import { z } from "zod";

// The parts of submit_return's write intents a suggestion names.
const returnParameters = z.looseObject({
  orderId: z.string(),
  lineId: z.string(),
  quantity: z.int(),
  reason: z.string(),
  returnFeeCents: z.int(),
});
const shipmentParameters = z.looseObject({ aftersalesId: z.string() });
const written = z.looseObject({ id: z.string() });

const lookItUp = (intent: HandoffWriteIntent) =>
  `先在业务系统按客户端参考号 ${intent.operationId} 查询，再决定是否补办，不要直接重新提交`;

// The handoff hook: the next step for the human taking over, by rule from where each return's
// two writes stand (ADR 0003). One suggestion per return the task started. It never throws:
// where a write intent does not read as expected, the suggestion is to look the write up.
export function suggestNextStep({ detail, writeIntents }: HandoffSituation): string {
  // A recheck handed off (RECHECK_HANDOFF): the return's writes went ahead under conditions that
  // have changed since, so finishing them is not the obvious next step.
  if (detail !== undefined) {
    const inEffect = writeIntents
      .filter((intent) => intent.tookEffect === true)
      .map((intent) => written.safeParse(intent.result).data?.id ?? intent.operationId);
    const which = inEffect.length === 0 ? "本任务的写入" : `已生效的 ${inEffect.join("、")}`;
    return `业务条件已变化（${detail.message}）：先按变化后的条件核对${which}，再与顾客商定撤销还是继续办理，不要直接补办`;
  }
  const of = (operation: string) =>
    writeIntents.filter(
      (intent) => intent.tool === "submit_return" && intent.operation === operation,
    );
  const returns = of("create_aftersales");
  if (returns.length === 0) {
    return "尚未向业务系统提交退货：核对顾客的订单与退货资格后，按顾客的诉求办理";
  }
  const shipments = of("create_return_shipment");
  return returns.map((aftersales) => nextStepForReturn(aftersales, shipments)).join("；");
}

function nextStepForReturn(
  aftersales: HandoffWriteIntent,
  shipments: readonly HandoffWriteIntent[],
): string {
  const request = returnParameters.safeParse(aftersales.parameters).data;
  if (request === undefined) {
    return `操作标识 ${aftersales.operationId} 的退货记录读不出订单与商品行：${lookItUp(aftersales)}`;
  }
  const line = `订单 ${request.orderId} 商品行 ${request.lineId}`;
  if (aftersales.state === "REJECTED" && aftersales.error !== null) {
    const { code, message } = aftersales.error;
    return `业务系统拒绝了${line} 的退货（${code}：${message}）：向顾客说明原因，不要重复提交`;
  }
  if (aftersales.tookEffect === null) {
    return `${line} 的售后单是否已创建无法确认：${lookItUp(aftersales)}`;
  }
  if (!aftersales.tookEffect) {
    const confirmed = `数量 ${request.quantity}，原因“${request.reason}”，运费 ${request.returnFeeCents} 分`;
    return `${line} 的售后单没有创建：核对退货资格后，按顾客已确认的参数（${confirmed}）代为提交退货`;
  }
  const id = written.safeParse(aftersales.result).data?.id;
  if (id === undefined) {
    return `${line} 的售后单已创建，但记下的结果里没有单号：${lookItUp(aftersales)}`;
  }
  const shipment = shipments.find(
    (intent) => shipmentParameters.safeParse(intent.parameters).data?.aftersalesId === id,
  );
  if (shipment?.tookEffect === null) {
    return `${line} 的售后单 ${id} 已创建，寄回单是否已生成无法确认：${lookItUp(shipment)}`;
  }
  if (shipment?.tookEffect === true) {
    const shipmentId = written.safeParse(shipment.result).data?.id;
    return shipmentId === undefined
      ? `${line} 的售后单 ${id} 与寄回单均已生成，但记下的结果里没有寄回单号：${lookItUp(shipment)}`
      : `${line} 的售后单 ${id} 与寄回单 ${shipmentId} 均已生成：把寄回信息告知顾客即可，不要重复提交`;
  }
  return `${line} 的售后单 ${id} 已创建，寄回单尚未生成：为售后单 ${id} 生成寄回单并告知顾客，不要再次创建售后单`;
}
