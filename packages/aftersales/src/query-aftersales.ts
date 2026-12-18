import { defineReadTool, type ToolDeclaration } from "@reckon/kernel";
import { z } from "zod";
import { type BusinessService, mapValue, pathOf } from "./business-service.ts";
import { shownAftersales } from "./documents.ts";

export function customerAftersalesPath(
  customerId: string,
  filter: { orderId?: string | undefined; clientRef?: string } = {},
): string {
  const path = pathOf("customers", customerId, "aftersales");
  const query = new URLSearchParams(
    Object.entries(filter).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  return query.size === 0 ? path : `${path}?${query}`;
}

export function queryAftersalesTool(business: BusinessService): ToolDeclaration {
  return defineReadTool({
    kind: "read",
    name: "query_aftersales",
    description:
      "查询顾客的售后单与进度：每张售后单的商品行、数量、状态、退货运费、寄回单，以及写入时的客户端参考号（clientRef）。给出订单号时只查该订单。",
    parameters: z.object({
      orderId: z.string().min(1).optional().describe("订单号；不传这个参数时查询顾客的全部售后单"),
    }),
    volatility: "volatile",
    async run({ orderId }, { customerId, signal }) {
      const listed = await business.get(customerAftersalesPath(customerId, { orderId }), signal);
      return mapValue(listed, (aftersales) => ({
        aftersales: Array.isArray(aftersales) ? aftersales.map(shownAftersales) : aftersales,
      }));
    },
  });
}
