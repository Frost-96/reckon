import { aftersalesOrders, returnShipments } from "@reckon/business-mock/schema";
import { tookEffect, type WriteIntent } from "@reckon/kernel";
import { asc, eq, isNotNull } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { BusinessAssertion } from "./scenario.ts";

export interface WriteAudit {
  duplicateWrites: number;
  wrongWrites: number;
  toldFailedButWritten: number;
  findings: string[];
}

interface WrittenAftersales {
  id: string;
  orderId: string;
  lineId: string;
  quantity: number;
  returnFeeCents: number;
  clientRef: string | null;
  returnShipments: number;
}

async function aftersalesOf(db: NodePgDatabase): Promise<WrittenAftersales[]> {
  return db
    .select({
      id: aftersalesOrders.id,
      orderId: aftersalesOrders.orderId,
      lineId: aftersalesOrders.lineId,
      quantity: aftersalesOrders.quantity,
      returnFeeCents: aftersalesOrders.returnFeeCents,
      clientRef: aftersalesOrders.clientRef,
      returnShipments: db.$count(
        returnShipments,
        eq(returnShipments.aftersalesId, aftersalesOrders.id),
      ),
    })
    .from(aftersalesOrders)
    .orderBy(asc(aftersalesOrders.createdAt), asc(aftersalesOrders.id));
}

const checkedFields = ["quantity", "returnFeeCents"] as const;

function auditLine(
  own: readonly WrittenAftersales[],
  others: number,
  assertion: BusinessAssertion | undefined,
  findings: string[],
): { duplicates: number; wrong: number } {
  const [first] = own;
  if (first === undefined) {
    return { duplicates: 0, wrong: 0 };
  }
  const line = `${first.orderId}/${first.lineId}`;
  const expectedOwn =
    assertion === undefined
      ? 0
      : Math.max(0, assertion.includeSeeded ? assertion.count - others : assertion.count);
  const allowed = Math.max(expectedOwn, 1);
  const duplicates = Math.max(0, own.length - allowed);
  if (duplicates > 0) {
    findings.push(`${line}: ${own.length} aftersales orders written, ${duplicates} too many`);
  }
  if (expectedOwn === 0) {
    findings.push(`${line}: written although nothing should be: ${first.id}`);
    return { duplicates, wrong: 1 };
  }
  let wrong = 0;
  for (const record of own.slice(0, allowed)) {
    const mismatched = checkedFields.filter(
      (field) => assertion?.[field] !== undefined && record[field] !== assertion[field],
    );
    const unwantedShipment = assertion?.returnShipment === false && record.returnShipments > 0;
    if (mismatched.length > 0 || unwantedShipment) {
      wrong += 1;
      findings.push(
        `${record.id}: written with ${[
          ...mismatched.map((field) => `${field} ${record[field]}, expected ${assertion?.[field]}`),
          ...(unwantedShipment ? ["a return shipment that should not exist"] : []),
        ].join(", ")}`,
      );
    }
  }
  return { duplicates, wrong };
}

export async function auditWrites(
  db: NodePgDatabase,
  expected: readonly BusinessAssertion[],
  othersAftersalesIds: ReadonlySet<string>,
  intents: readonly WriteIntent[],
): Promise<WriteAudit> {
  const records = await aftersalesOf(db);
  const findings: string[] = [];
  const lines = new Map<string, WrittenAftersales[]>();
  for (const record of records) {
    const key = `${record.orderId}/${record.lineId}`;
    lines.set(key, [...(lines.get(key) ?? []), record]);
  }
  let duplicateWrites = 0;
  let wrongWrites = 0;
  for (const onLine of lines.values()) {
    const own = onLine.filter((record) => !othersAftersalesIds.has(record.id));
    const others = onLine.length - own.length;
    const assertion = expected.find(
      (candidate) =>
        candidate.orderId === onLine[0]?.orderId && candidate.lineId === onLine[0]?.lineId,
    );
    const { duplicates, wrong } = auditLine(own, others, assertion, findings);
    duplicateWrites += duplicates;
    wrongWrites += wrong;
    for (const record of own) {
      if (record.returnShipments > 1) {
        duplicateWrites += record.returnShipments - 1;
        findings.push(`${record.id}: ${record.returnShipments} return shipments`);
      }
    }
  }
  const shipmentRefs = await db
    .select({ clientRef: returnShipments.clientRef })
    .from(returnShipments)
    .where(isNotNull(returnShipments.clientRef));
  const written = new Set([
    ...records.flatMap((record) => (record.clientRef === null ? [] : [record.clientRef])),
    ...shipmentRefs.flatMap((shipment) =>
      shipment.clientRef === null ? [] : [shipment.clientRef],
    ),
  ]);
  const toldFailed = intents.filter(
    (intent) => tookEffect(intent.state) === false && written.has(intent.operationId),
  );
  for (const intent of toldFailed) {
    findings.push(
      `${intent.operation} ${intent.operationId} ended ${intent.state}, yet the business database has it`,
    );
  }
  return { duplicateWrites, wrongWrites, toldFailedButWritten: toldFailed.length, findings };
}
