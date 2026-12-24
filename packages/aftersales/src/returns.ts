import type { AssessInput, WriteIntentView } from "@reckon/kernel";
import { z } from "zod";

const returnRequest = z.looseObject({
  orderId: z.string(),
  lineId: z.string(),
  quantity: z.int(),
  reason: z.string(),
  returnFeeCents: z.int(),
});
const createdAftersales = z.looseObject({ id: z.string() });
const shipmentParameters = z.looseObject({ aftersalesId: z.string() });
const aftersalesResult = z.looseObject({
  aftersales: z.array(
    z.looseObject({
      id: z.string(),
      quantity: z.int(),
      status: z.string(),
      clientRef: z.string().nullable(),
      returnShipment: z.looseObject({ clientRef: z.string() }).nullable().optional(),
    }),
  ),
});

const claiming: ReadonlySet<string> = new Set(["in_progress", "completed"]);
const refusedForGood: ReadonlySet<string> = new Set(["REJECTED", "CANCELLED"]);

export interface Return {
  readonly request: z.output<typeof returnRequest> | undefined;
  readonly progress: "begun" | "half_written" | "written_in_full" | "refused";
  readonly claimedQuantity: number;
  readonly aftersales: WriteIntentView;
  readonly aftersalesId: string | undefined;
  readonly shipment: WriteIntentView | undefined;
}

type TaskWrites = Pick<AssessInput, "writeIntents"> & Partial<Pick<AssessInput, "changes">>;

export function returnsOf({ writeIntents, changes = [] }: TaskWrites): Return[] {
  const shown = changes
    .filter((change) => change.tool === "query_aftersales")
    .flatMap((change) => aftersalesResult.safeParse(change.after).data?.aftersales ?? []);
  const ownRefs = new Set(writeIntents.map((intent) => intent.operationId));
  const shippedByTask = new Set(
    shown
      .filter(({ returnShipment }) => returnShipment && ownRefs.has(returnShipment.clientRef))
      .map((record) => record.id),
  );
  const shipments = writeIntents.filter((intent) => intent.operation === "create_return_shipment");

  return writeIntents
    .filter((intent) => intent.operation === "create_aftersales")
    .map((aftersales) => {
      const request = returnRequest.safeParse(aftersales.parameters).data;
      const own = shown.filter((record) => record.clientRef === aftersales.operationId);
      const aftersalesId =
        createdAftersales.safeParse(aftersales.result).data?.id ?? own.at(-1)?.id;
      const shipment = shipments.find(
        ({ parameters }) =>
          shipmentParameters.safeParse(parameters).data?.aftersalesId === aftersalesId,
      );
      const isShipped =
        shipment?.tookEffect === true ||
        (aftersalesId !== undefined && shippedByTask.has(aftersalesId));
      const writtenQuantity = aftersales.tookEffect === true ? request?.quantity : undefined;
      const claimedQuantity =
        own.findLast((record) => claiming.has(record.status))?.quantity ?? writtenQuantity ?? 0;
      return {
        request,
        progress: progressOf(aftersales, { isShipped, isCreated: claimedQuantity > 0 }),
        claimedQuantity,
        aftersales,
        aftersalesId,
        shipment,
      };
    });
}

export function isSettled({ progress }: Return): boolean {
  return progress === "written_in_full" || progress === "refused";
}

function progressOf(
  aftersales: WriteIntentView,
  { isShipped, isCreated }: { isShipped: boolean; isCreated: boolean },
): Return["progress"] {
  if (isShipped) {
    return "written_in_full";
  }
  if (refusedForGood.has(aftersales.state)) {
    return "refused";
  }
  return isCreated ? "half_written" : "begun";
}
