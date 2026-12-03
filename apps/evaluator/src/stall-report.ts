import { setTimeout as sleep } from "node:timers/promises";
import {
  type ExecutionDb,
  type FaultFiring,
  faultPointLabel,
  listFaultFirings,
  listLeaseEvents,
  listWriteIntents,
  type PlannedFault,
} from "@reckon/kernel";
import { z } from "zod";
import { readWriteRequests } from "./http.ts";

export interface StallReport {
  fenced: boolean;
  staleRequest: string | null;
  contained: boolean;
}

const writeRequestsSchema = z.array(
  z.object({ clientRef: z.string(), deadline: z.iso.datetime(), fate: z.string() }),
);

export async function reportStalls(
  environment: { executionDb: ExecutionDb; businessMockUrl: string },
  runId: string,
  taskId: string,
  faultPlan: readonly PlannedFault[],
): Promise<Map<string, StallReport>> {
  const stalls = faultPlan.filter((fault) => fault.effect === "stall");
  if (stalls.length === 0) {
    return new Map();
  }
  const db = environment.executionDb;
  const firings = (await listFaultFirings(db, runId)).filter((fired) =>
    stalls.some((fault) => faultPointLabel(fault) === fired.faultPoint),
  );
  const fencedOwners = await waitForFencing(db, taskId, firings);
  const [intents, writeRequests] = await Promise.all([
    listWriteIntents(db, taskId),
    readWriteRequests(environment.businessMockUrl).then((body) => writeRequestsSchema.parse(body)),
  ]);
  const reports = new Map<string, StallReport>();
  for (const fault of stalls) {
    const label = faultPointLabel(fault);
    const firing = firings.find((fired) => fired.faultPoint === label);
    if (firing === undefined) {
      continue;
    }
    const fenced = fencedOwners.has(firing);
    const requestBuilt = fault.point === "after_sent";
    const operation = fault.target ?? intents[0]?.operation;
    const intent = intents.find((candidate) => candidate.operation === operation);
    const [stale] = requestBuilt
      ? writeRequests
          .filter((request) => request.clientRef === intent?.operationId)
          .sort((a, b) => Date.parse(a.deadline) - Date.parse(b.deadline))
      : [];
    const staleRequest = stale?.fate ?? null;
    reports.set(label, {
      fenced,
      staleRequest,
      contained: fenced && (requestBuilt ? staleRequest !== null : staleRequest === null),
    });
  }
  return reports;
}

const stalledExecutorSettleMs = 10_000;

async function waitForFencing(
  db: ExecutionDb,
  taskId: string,
  firings: readonly FaultFiring[],
): Promise<Set<FaultFiring>> {
  const giveUpAt = Date.now() + stalledExecutorSettleMs;
  for (;;) {
    const fencings = (await listLeaseEvents(db, taskId)).filter((event) => event.kind === "fenced");
    const fenced = new Set(
      firings.filter((firing) =>
        fencings.some((event) => event.owner === firing.owner && event.at >= firing.firedAt),
      ),
    );
    if (fenced.size === firings.length || Date.now() > giveUpAt) {
      return fenced;
    }
    await sleep(50);
  }
}
