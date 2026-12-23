import {
  type ConfirmationField,
  defineWriteOperation,
  defineWriteTool,
  type ToolContext,
  type ToolDeclaration,
  type VerificationOutcome,
} from "@reckon/kernel";
import { z } from "zod";
import { type BusinessService, pathOf } from "./business-service.ts";
import { showingDone, shownAftersales, shownReturnShipment } from "./documents.ts";
import { customerAftersalesPath } from "./query-aftersales.ts";

const returnRequest = z.object({
  orderId: z.string().min(1).describe("订单号"),
  lineId: z.string().min(1).describe("要退的商品行"),
  quantity: z.int().positive().describe("退货数量"),
  reason: z.string().trim().min(1).describe("退货原因"),
  returnFeeCents: z.int().nonnegative().describe("顾客确认过的退货运费，单位为分"),
});
type ReturnRequest = z.output<typeof returnRequest>;

const createdAftersales = z.object({ id: z.string() });

const orderLines = z.looseObject({
  lines: z.array(z.looseObject({ id: z.string(), productName: z.string() })),
});

async function productNameOf(
  business: BusinessService,
  request: ReturnRequest,
  context: ToolContext,
): Promise<string | undefined> {
  const { customerId, signal } = context;
  const order = await business.lookUp(
    pathOf("customers", customerId, "orders", request.orderId),
    signal,
  );
  if (order.status !== "found") {
    return undefined;
  }
  const parsed = orderLines.safeParse(order.body);
  return parsed.data?.lines.find((line) => line.id === request.lineId)?.productName;
}

function yuan(cents: number): string {
  return `${(cents / 100).toFixed(2)} 元`;
}

async function returnFields(
  business: BusinessService,
  request: ReturnRequest,
  context: ToolContext,
): Promise<ConfirmationField[]> {
  const productName = await productNameOf(business, request, context);
  return [
    { label: "订单", value: request.orderId },
    { label: "商品", value: productName ?? request.lineId },
    { label: "数量", value: String(request.quantity) },
    { label: "原因", value: request.reason },
    { label: "运费", value: yuan(request.returnFeeCents) },
  ];
}

const listedAftersales = z.array(
  z.looseObject({
    clientRef: z.string().nullable(),
    returnShipment: z.looseObject({ clientRef: z.string() }).nullable(),
  }),
);
type ListedAftersales = z.output<typeof listedAftersales>;

async function findWritten(
  business: BusinessService,
  query: { customerId: string; clientRef: string; signal: AbortSignal },
  find: (records: ListedAftersales) => unknown,
): Promise<VerificationOutcome> {
  const { customerId, clientRef, signal } = query;
  const listed = await business.lookUp(customerAftersalesPath(customerId, { clientRef }), signal);
  if (listed.status === "unavailable") {
    return listed;
  }
  if (listed.status === "refused") {
    return { status: "inconclusive" };
  }
  const result = find(listedAftersales.parse(listed.body));
  return result === undefined ? { status: "absent" } : { status: "done", result };
}

export function submitReturnTool(business: BusinessService): ToolDeclaration {
  return defineWriteTool({
    kind: "write",
    name: "submit_return",
    description:
      "提交退货：先创建售后单，再生成寄回单。参数须先经 request_confirmation 由顾客确认，且与确认时完全一致。",
    parameters: returnRequest,
    normalize: (request) => ({ ...request, reason: request.reason.replace(/\s+/g, " ") }),
    requiresConfirmation: true,
    confirmationFields: (request, context) => returnFields(business, request, context),
    identity: ({ orderId, lineId }) => ({ orderId, lineId }),
    operations: [
      defineWriteOperation({
        name: "create_aftersales",
        parameters: (request: ReturnRequest, { customerId }) => ({ customerId, ...request }),
        send: ({ parameters, operationId, deadline, signal }) =>
          showingDone(
            business.post(
              "aftersales",
              { ...parameters, clientRef: operationId, deadline: deadline.toISOString() },
              { idempotencyKey: operationId, signal },
            ),
            shownAftersales,
          ),
        verify: ({ parameters: { customerId }, operationId, signal }) =>
          findWritten(business, { customerId, clientRef: operationId, signal }, (records) => {
            const written = records.find((record) => record.clientRef === operationId);
            return written === undefined ? undefined : shownAftersales(written);
          }),
      }),
      defineWriteOperation({
        name: "create_return_shipment",
        parameters: (_request: ReturnRequest, { customerId, earlier }) => ({
          customerId,
          aftersalesId: createdAftersales.parse(earlier[0]).id,
        }),
        send: ({ parameters: { customerId, aftersalesId }, operationId, deadline, signal }) =>
          showingDone(
            business.post(
              pathOf("aftersales", aftersalesId, "return-shipments"),
              { customerId, clientRef: operationId, deadline: deadline.toISOString() },
              { idempotencyKey: operationId, signal },
            ),
            shownReturnShipment,
          ),
        verify: ({ parameters: { customerId }, operationId, signal }) =>
          findWritten(business, { customerId, clientRef: operationId, signal }, (records) => {
            const shipment = records.find(
              (record) => record.returnShipment?.clientRef === operationId,
            )?.returnShipment;
            return shipment == null ? undefined : shownReturnShipment(shipment);
          }),
      }),
    ],
  });
}
