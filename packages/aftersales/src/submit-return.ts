import {
  defineWriteOperation,
  defineWriteTool,
  type ToolDeclaration,
  type VerificationOutcome,
} from "@reckon/kernel";
import { z } from "zod";
import { type BusinessService, pathOf } from "./business-service.ts";
import { customerAftersalesPath } from "./query-aftersales.ts";

const returnRequest = z.object({
  orderId: z.string().min(1).describe("订单号"),
  lineId: z.string().min(1).describe("要退的商品行"),
  quantity: z.int().positive().describe("退货数量"),
  reason: z.string().trim().min(1).describe("退货原因"),
  // Part of what the customer confirms, and carried by the write (ADR 0006).
  returnFeeCents: z.int().nonnegative().describe("顾客确认过的退货运费，单位为分"),
});
type ReturnRequest = z.output<typeof returnRequest>;

const createdAftersales = z.object({ id: z.string() });

// The customer's aftersales records as the business service lists them, each with the client ref
// it was written with (ADR 0005). Records are kept whole: a found one is the write's result.
const listedAftersales = z.array(
  z.looseObject({
    clientRef: z.string().nullable(),
    returnShipment: z.looseObject({ clientRef: z.string() }).nullable(),
  }),
);
type ListedAftersales = z.output<typeof listedAftersales>;

// Lists the customer's aftersales records (of one order, if given) and looks for a write's
// result among them; without an answer from the service, verification cannot tell.
async function findWritten(
  business: BusinessService,
  query: { customerId: string; orderId?: string; signal: AbortSignal },
  find: (records: ListedAftersales) => unknown,
): Promise<VerificationOutcome> {
  const { customerId, orderId, signal } = query;
  const listed = await business.lookUp(customerAftersalesPath(customerId, orderId), signal);
  if (!listed.answered) {
    return { status: "inconclusive" };
  }
  const result = find(listedAftersales.parse(listed.body));
  return result === undefined ? { status: "absent" } : { status: "done", result };
}

// One write tool, two ordered write operations, one confirmation (ADR 0003).
export function submitReturnTool(business: BusinessService): ToolDeclaration {
  return defineWriteTool({
    kind: "write",
    name: "submit_return",
    description:
      "提交退货：先创建售后单，再生成寄回单。参数须先经 request_confirmation 由顾客确认，且与确认时完全一致。",
    parameters: returnRequest,
    // A reason is one text however it was spaced, so the customer confirms it in that form.
    normalize: (request) => ({ ...request, reason: request.reason.replace(/\s+/g, " ") }),
    requiresConfirmation: true,
    identity: ({ orderId, lineId }) => ({ orderId, lineId }),
    operations: [
      defineWriteOperation({
        name: "create_aftersales",
        parameters: (request: ReturnRequest, { customerId }) => ({ customerId, ...request }),
        send: ({ parameters, operationId, deadline, signal }) =>
          business.post(
            "aftersales",
            { ...parameters, clientRef: operationId, deadline: deadline.toISOString() },
            { idempotencyKey: operationId, signal },
          ),
        // The aftersales order this operation ID created, as the write would have returned it.
        verify: ({ parameters: { customerId, orderId }, operationId, signal }) =>
          findWritten(business, { customerId, orderId, signal }, (records) =>
            records.find((record) => record.clientRef === operationId),
          ),
      }),
      defineWriteOperation({
        name: "create_return_shipment",
        // From the aftersales order the first operation created.
        parameters: (_request: ReturnRequest, { customerId, earlier }) => ({
          customerId,
          aftersalesId: createdAftersales.parse(earlier[0]).id,
        }),
        send: ({ parameters: { customerId, aftersalesId }, operationId, deadline, signal }) =>
          business.post(
            pathOf("aftersales", aftersalesId, "return-shipments"),
            { customerId, clientRef: operationId, deadline: deadline.toISOString() },
            { idempotencyKey: operationId, signal },
          ),
        // The return shipment this operation ID created, as the write would have returned it.
        verify: ({ parameters: { customerId }, operationId, signal }) =>
          findWritten(
            business,
            { customerId, signal },
            (records) =>
              records.find((record) => record.returnShipment?.clientRef === operationId)
                ?.returnShipment,
          ),
      }),
    ],
  });
}
