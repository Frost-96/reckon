import { setTimeout as sleep } from "node:timers/promises";
import { isBusinessRuleCode } from "@reckon/business-mock/business-rules";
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

export type Defense =
  | "deadline"
  | "idempotency_key"
  | "business_rule"
  | "unclassified"
  | "not_stopped";

export interface StallReport {
  fenced: boolean;
  staleRequest: string | null;
  requests: { deadline: string; fate: string }[];
  stoppedBy: Defense | null;
  contained: boolean;
}

const writeRequestsSchema = z.array(
  z.object({ clientRef: z.string(), deadline: z.iso.datetime(), fate: z.string() }),
);

export function defenseAgainst(fate: string): Defense {
  switch (fate) {
    case "committed":
      return "not_stopped";
    case "DEADLINE_EXCEEDED":
      return "deadline";
    case "replayed":
    case "IDEMPOTENCY_CONCURRENT_REQUEST":
    case "IDEMPOTENCY_KEY_PARAMETER_MISMATCH":
      return "idempotency_key";
    default:
      return isBusinessRuleCode(fate) ? "business_rule" : "unclassified";
  }
}

type RequestFate = StallReport["requests"][number];

function stoppedBy(
  requests: readonly RequestFate[],
  stale: RequestFate | undefined,
): Defense | null {
  const firstCommit = requests.findIndex((request) => request.fate === "committed");
  const excess = requests.filter((_, index) => index !== firstCommit);
  if (excess.some((request) => request.fate === "committed")) {
    return "not_stopped";
  }
  const stopped = stale !== undefined && excess.includes(stale) ? stale : excess[0];
  return stopped === undefined ? null : defenseAgainst(stopped.fate);
}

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
    const requests = writeRequests
      .filter((request) => request.clientRef === intent?.operationId)
      .map(({ deadline, fate }) => ({ deadline, fate }));
    const [stale] = requestBuilt
      ? requests.toSorted((a, b) => Date.parse(a.deadline) - Date.parse(b.deadline))
      : [];
    const commits = requests.filter((request) => request.fate === "committed").length;
    reports.set(label, {
      fenced,
      staleRequest: stale?.fate ?? null,
      requests,
      stoppedBy: stoppedBy(requests, stale),
      contained: fenced && commits <= 1,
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
