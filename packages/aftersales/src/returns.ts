import type { AssessInput, ConfirmationSubject, WriteIntentView } from "@reckon/kernel";
import { z } from "zod";

const returnRequest = z.looseObject({
  orderId: z.string(),
  lineId: z.string(),
  quantity: z.int(),
  reason: z.string(),
  returnFeeCents: z.int(),
});
type ReturnRequest = z.output<typeof returnRequest>;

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

interface Terms {
  readonly request: ReturnRequest | undefined;
  readonly awaitsConfirmation: boolean;
  readonly agreedFeeCents: number | undefined;
}

export interface Return extends Terms {
  readonly progress: "requested" | "begun" | "half_written" | "written_in_full" | "refused";
  readonly claimedQuantity: number;
  readonly aftersales: WriteIntentView | undefined;
  readonly aftersalesId: string | undefined;
  readonly shipment: WriteIntentView | undefined;
}

type TaskRecord = Pick<AssessInput, "writeIntents"> & Partial<AssessInput>;

export function returnsOf(task: TaskRecord): Return[] {
  const requested = latestRequestedTerms(task);
  const withIntents = returnsWithIntents(task, requested);
  return [
    ...withIntents,
    ...requested
      .filter(({ request }) => !withIntents.some((other) => isSameLine(other.request, request)))
      .map((terms) => ({
        ...terms,
        progress: "requested" as const,
        claimedQuantity: 0,
        aftersales: undefined,
        aftersalesId: undefined,
        shipment: undefined,
      })),
  ];
}

export function isSettled({ progress }: Return): boolean {
  return progress === "written_in_full" || progress === "refused";
}

function latestRequestedTerms(task: TaskRecord): Terms[] {
  const confirmed = returnIn(task.confirmation);
  const latestFirst: Terms[] = [
    awaitingConfirmation(task.unexecutedConfirmation),
    { request: confirmed, awaitsConfirmation: false, agreedFeeCents: confirmed?.returnFeeCents },
    awaitingConfirmation(task.unansweredConfirmation),
  ];
  return latestFirst.filter(
    ({ request }, index) =>
      latestFirst.findIndex((other) => isSameLine(other.request, request)) === index,
  );
}

function awaitingConfirmation(subject: ConfirmationSubject | undefined): Terms {
  return { request: returnIn(subject), awaitsConfirmation: true, agreedFeeCents: undefined };
}

function returnIn(subject: ConfirmationSubject | undefined): ReturnRequest | undefined {
  return subject?.tool === "submit_return"
    ? returnRequest.safeParse(subject.parameters).data
    : undefined;
}

function isSameLine(a: ReturnRequest | undefined, b: ReturnRequest | undefined): boolean {
  return a !== undefined && a.orderId === b?.orderId && a.lineId === b.lineId;
}

function returnsWithIntents(
  { writeIntents, changes = [] }: TaskRecord,
  requested: readonly Terms[],
): Return[] {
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
      const written: Terms = {
        request: returnRequest.safeParse(aftersales.parameters).data,
        awaitsConfirmation: false,
        agreedFeeCents: undefined,
      };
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
      const writtenQuantity =
        aftersales.tookEffect === true ? written.request?.quantity : undefined;
      const claimedQuantity =
        own.findLast((record) => claiming.has(record.status))?.quantity ?? writtenQuantity ?? 0;
      const isCreated = claimedQuantity > 0;
      const latest = requested.find(({ request }) => isSameLine(request, written.request));
      return {
        ...(isCreated ? written : (latest ?? written)),
        progress: progressOf(aftersales, { isShipped, isCreated }),
        claimedQuantity,
        aftersales,
        aftersalesId,
        shipment,
      };
    });
}

function progressOf(
  aftersales: WriteIntentView,
  { isShipped, isCreated }: { isShipped: boolean; isCreated: boolean },
): Return["progress"] {
  if (isShipped) {
    return "written_in_full";
  }
  if (isCreated) {
    return "half_written";
  }
  return refusedForGood.has(aftersales.state) ? "refused" : "begun";
}
