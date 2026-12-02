import type { HandoffWriteIntent } from "@reckon/kernel";
import { expect, test } from "vitest";
import { createAftersalesPackage } from "./index.ts";

// The handoff hook: what a human taking over should do next, by rule from the write intents.
const { suggestNextStep } = createAftersalesPackage({
  businessServiceUrl: "http://business.invalid",
});

const returnParameters = {
  customerId: "C1",
  orderId: "O1",
  lineId: "L1",
  quantity: 1,
  reason: "不想要了",
  returnFeeCents: 800,
};

function intent(
  operation: "create_aftersales" | "create_return_shipment",
  fields: Partial<HandoffWriteIntent>,
): HandoffWriteIntent {
  return {
    tool: "submit_return",
    operation,
    operationId: `op-${operation}`,
    state: "CONFIRMED",
    parameters:
      operation === "create_aftersales"
        ? returnParameters
        : { customerId: "C1", aftersalesId: "AS-1" },
    result: null,
    error: null,
    verification: null,
    tookEffect: true,
    ...fields,
  };
}

const created = intent("create_aftersales", { result: { id: "AS-1" } });

test.each([
  {
    case: "nothing written",
    writeIntents: [],
    nextStep: "尚未向业务系统提交退货：核对顾客的订单与退货资格后，按顾客的诉求办理",
  },
  {
    case: "the return was turned away before it was handled",
    writeIntents: [intent("create_aftersales", { state: "PREPARED", tookEffect: false })],
    nextStep:
      "订单 O1 商品行 L1 的售后单没有创建：核对退货资格后，按顾客已确认的参数（数量 1，原因“不想要了”，运费 800 分）代为提交退货",
  },
  {
    case: "the aftersales order created, the return shipment not",
    writeIntents: [created],
    nextStep:
      "订单 O1 商品行 L1 的售后单 AS-1 已创建，寄回单尚未生成：为售后单 AS-1 生成寄回单并告知顾客，不要再次创建售后单",
  },
  {
    case: "both written, the shipment found by verification",
    writeIntents: [
      created,
      intent("create_return_shipment", {
        state: "VERIFIED_DONE",
        verification: "done",
        result: { id: "RS-1" },
      }),
    ],
    nextStep:
      "订单 O1 商品行 L1 的售后单 AS-1 与寄回单 RS-1 均已生成：把寄回信息告知顾客即可，不要重复提交",
  },
  {
    case: "the aftersales order's outcome unknown",
    writeIntents: [
      intent("create_aftersales", {
        state: "HANDOFF",
        verification: "inconclusive",
        tookEffect: null,
        error: { code: "VERIFICATION_INCONCLUSIVE", message: "核验无法判断" },
      }),
    ],
    nextStep:
      "订单 O1 商品行 L1 的售后单是否已创建无法确认：先在业务系统按客户端参考号 op-create_aftersales 查询，再决定是否补办，不要直接重新提交",
  },
  {
    case: "the return refused by a business rule",
    writeIntents: [
      intent("create_aftersales", {
        state: "REJECTED",
        tookEffect: false,
        error: { code: "RETURN_WINDOW_EXPIRED", message: "已超过售后期限" },
      }),
    ],
    nextStep:
      "业务系统拒绝了订单 O1 商品行 L1 的退货（RETURN_WINDOW_EXPIRED：已超过售后期限）：向顾客说明原因，不要重复提交",
  },
  // What a write left behind is not what this hook expects: it never throws, it says to look
  // the write up instead.
  {
    case: "an aftersales order written with no id in its result",
    writeIntents: [intent("create_aftersales", { result: { status: "in_progress" } })],
    nextStep:
      "订单 O1 商品行 L1 的售后单已创建，但记下的结果里没有单号：先在业务系统按客户端参考号 op-create_aftersales 查询，再决定是否补办，不要直接重新提交",
  },
  {
    case: "a return shipment written with no id in its result",
    writeIntents: [created, intent("create_return_shipment", { result: null })],
    nextStep:
      "订单 O1 商品行 L1 的售后单 AS-1 与寄回单均已生成，但记下的结果里没有寄回单号：先在业务系统按客户端参考号 op-create_return_shipment 查询，再决定是否补办，不要直接重新提交",
  },
  {
    case: "a return whose parameters are not a return's",
    writeIntents: [intent("create_aftersales", { parameters: { orderId: 7 } })],
    nextStep:
      "操作标识 op-create_aftersales 的退货记录读不出订单与商品行：先在业务系统按客户端参考号 op-create_aftersales 查询，再决定是否补办，不要直接重新提交",
  },
])("$case", ({ writeIntents, nextStep }) => {
  expect(suggestNextStep?.({ reason: "LEASE_EXPIRED", writeIntents })).toBe(nextStep);
});
