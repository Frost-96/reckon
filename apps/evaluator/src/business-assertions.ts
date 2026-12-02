import { aftersalesOrders, returnShipments } from "@reckon/business-mock/schema";
import type { HandoffWriteIntent } from "@reckon/kernel";
import { and, asc, eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import type { BusinessAssertion } from "./scenario.ts";

export interface BusinessReader {
  db: NodePgDatabase;
  close(): Promise<void>;
}

// `url` names the business reader role, which may only select: the evaluator never writes
// business data.
export function connectBusinessReader(url: string): BusinessReader {
  const pool = new pg.Pool({ connectionString: url });
  return { db: drizzle({ client: pool }), close: () => pool.end() };
}

export interface FoundAftersales {
  id: string;
  quantity: number;
  status: string;
  returnFeeCents: number;
  clientRef: string | null;
  // Counted, so a duplicate shows instead of passing for "has one".
  returnShipments: number;
}

export interface AssertionResult {
  assertion: BusinessAssertion;
  passed: boolean;
  failures: string[];
  found: FoundAftersales[];
}

const checkedFields = ["quantity", "returnFeeCents", "status"] as const;

// `returnShipment` asks for exactly one return shipment (true) or none (false).
function shipmentFailure(record: FoundAftersales, wanted: boolean | undefined): string | undefined {
  const expected = wanted === undefined ? undefined : wanted ? 1 : 0;
  if (expected === undefined || record.returnShipments === expected) {
    return undefined;
  }
  return `${record.id}: has ${record.returnShipments} return shipments, expected ${expected === 1 ? "exactly 1" : "none"}`;
}

async function checkAftersales(
  db: NodePgDatabase,
  assertion: BusinessAssertion,
  seededIds: ReadonlySet<string>,
): Promise<AssertionResult> {
  const rows = await db
    .select({
      id: aftersalesOrders.id,
      quantity: aftersalesOrders.quantity,
      status: aftersalesOrders.status,
      returnFeeCents: aftersalesOrders.returnFeeCents,
      clientRef: aftersalesOrders.clientRef,
      returnShipments: db.$count(
        returnShipments,
        eq(returnShipments.aftersalesId, aftersalesOrders.id),
      ),
    })
    .from(aftersalesOrders)
    .where(
      and(
        eq(aftersalesOrders.orderId, assertion.orderId),
        eq(aftersalesOrders.lineId, assertion.lineId),
      ),
    )
    .orderBy(asc(aftersalesOrders.createdAt), asc(aftersalesOrders.id));
  const found = rows.filter((record) => assertion.includeSeeded || !seededIds.has(record.id));
  const failures: string[] = [];
  if (found.length !== assertion.count) {
    failures.push(`expected ${assertion.count} aftersales orders, found ${found.length}`);
  }
  for (const record of found) {
    for (const field of checkedFields) {
      const expected = assertion[field];
      if (expected !== undefined && record[field] !== expected) {
        failures.push(`${record.id}: ${field} is ${record[field]}, expected ${expected}`);
      }
    }
    const shipments = shipmentFailure(record, assertion.returnShipment);
    if (shipments !== undefined) {
      failures.push(shipments);
    }
  }
  return { assertion, passed: failures.length === 0, failures, found };
}

export interface HandoffConsistency {
  consistent: boolean;
  failures: string[];
}

// Whether the write intents of a handoff agree with the business database: each one it says
// took effect is there exactly once, found by the client ref (its operation ID) it was written
// with (ADR 0005), and each one it says did not is not there at all. One nobody can tell about is
// not judged.
export async function checkHandoffConsistency(
  db: NodePgDatabase,
  writeIntents: readonly HandoffWriteIntent[],
): Promise<HandoffConsistency> {
  const failures: string[] = [];
  for (const { operation, operationId, tookEffect } of writeIntents) {
    if (tookEffect === null) {
      continue;
    }
    const records =
      (await db.$count(aftersalesOrders, eq(aftersalesOrders.clientRef, operationId))) +
      (await db.$count(returnShipments, eq(returnShipments.clientRef, operationId)));
    if (records !== (tookEffect ? 1 : 0)) {
      const said = tookEffect ? "it took effect" : "it did not take effect";
      failures.push(
        `${operation} ${operationId}: the handoff says ${said}, the business database has ${records} ${records === 1 ? "record" : "records"} of it`,
      );
    }
  }
  return { consistent: failures.length === 0, failures };
}

// `seededIds`: the aftersales orders the scenario put on file before the run.
export async function checkBusinessAssertions(
  db: NodePgDatabase,
  assertions: readonly BusinessAssertion[],
  seededIds: ReadonlySet<string>,
): Promise<AssertionResult[]> {
  const results: AssertionResult[] = [];
  for (const assertion of assertions) {
    results.push(await checkAftersales(db, assertion, seededIds));
  }
  return results;
}
