import {
  type ExecutionDb,
  faultPointLabel,
  type LeaseEventKind,
  type PlannedFault,
} from "@reckon/kernel";
import {
  executorStarts,
  faultFirings,
  handoffs,
  leaseEvents,
  steps,
  tasks,
} from "@reckon/kernel/schema";
import { and, type Column, eq, gt, lte, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { StallReport } from "./stall-report.ts";
import { pairTakeovers } from "./takeover-pairing.ts";

export interface RecoveryTimings {
  detectionMs: number | null;
  claimMs: number | null;
  rebuildMs: number | null;
  resumeMs: number | null;
}

export interface FaultReport {
  faultPoint: string;
  fired: boolean;
  recovery: RecoveryTimings | null;
  containerRestartMs: number | null;
  modelCallsBefore: number | null;
  stall?: StallReport;
}

export interface TakeoverReport {
  faults: FaultReport[];
  unplannedTakeovers: number;
}

interface LeaseEvent {
  taskId: string;
  version: number;
  kind: LeaseEventKind;
  at: number;
}

const dead = alias(executorStarts, "dead");
const restarted = alias(executorStarts, "restarted");

function microseconds(column: Column) {
  return sql<number>`(extract(epoch from ${column}) * 1000000)::float8`;
}

function msFrom(from: number | undefined, to: number | undefined): number | null {
  return from === undefined || to === undefined ? null : (to - from) / 1000;
}

function recoveryAfter(
  expiry: LeaseEvent,
  firedAt: number,
  events: readonly LeaseEvent[],
  handoffTimes: readonly { taskId: string; at: number }[],
): RecoveryTimings {
  const ofTakeover = (kind: LeaseEventKind) =>
    events.find(
      (event) =>
        event.taskId === expiry.taskId &&
        event.kind === kind &&
        event.version === expiry.version + 1,
    )?.at;
  const claimed = ofTakeover("claimed");
  const rebuilt = ofTakeover("rebuilt");
  const handedOff =
    rebuilt === undefined
      ? undefined
      : handoffTimes
          .filter((handoff) => handoff.taskId === expiry.taskId && handoff.at >= rebuilt)
          .reduce<number | undefined>(
            (earliest, { at }) => Math.min(earliest ?? at, at),
            undefined,
          );
  return {
    detectionMs: msFrom(firedAt, expiry.at),
    claimMs: msFrom(expiry.at, claimed),
    rebuildMs: msFrom(claimed, rebuilt),
    resumeMs: msFrom(rebuilt, ofTakeover("resumed") ?? handedOff),
  };
}

export async function reportTakeovers(
  db: ExecutionDb,
  runId: string,
  faultPlan: readonly PlannedFault[],
): Promise<TakeoverReport> {
  const firings = await db
    .select({
      faultPoint: faultFirings.faultPoint,
      taskId: faultFirings.taskId,
      at: microseconds(faultFirings.firedAt),
      modelCallsBefore: db.$count(
        steps,
        and(
          eq(steps.taskId, faultFirings.taskId),
          eq(steps.kind, "model"),
          lte(steps.createdAt, faultFirings.firedAt),
        ),
      ),
    })
    .from(faultFirings)
    .where(eq(faultFirings.runId, runId));
  const events: LeaseEvent[] = await db
    .select({
      taskId: leaseEvents.taskId,
      version: leaseEvents.version,
      kind: leaseEvents.kind,
      at: microseconds(leaseEvents.at),
    })
    .from(leaseEvents)
    .innerJoin(tasks, eq(tasks.id, leaseEvents.taskId))
    .where(eq(tasks.runId, runId));
  const handoffTimes = await db
    .select({ taskId: handoffs.taskId, at: microseconds(handoffs.createdAt) })
    .from(handoffs)
    .innerJoin(tasks, eq(tasks.id, handoffs.taskId))
    .where(eq(tasks.runId, runId));
  const restarts = await db
    .select({
      faultPoint: faultFirings.faultPoint,
      containerRestartMs: sql<number>`(extract(epoch from min(${restarted.startedAt}) - ${faultFirings.firedAt}) * 1000)::float8`,
    })
    .from(faultFirings)
    .innerJoin(dead, eq(dead.owner, faultFirings.owner))
    .innerJoin(
      restarted,
      and(eq(restarted.host, dead.host), gt(restarted.startedAt, faultFirings.firedAt)),
    )
    .where(eq(faultFirings.runId, runId))
    .groupBy(faultFirings.faultPoint, faultFirings.firedAt);
  const { pairs, unplannedExpiries } = pairTakeovers(
    firings,
    events.filter((event) => event.kind === "expired"),
  );
  const faults = faultPlan.map((fault): FaultReport => {
    const faultPoint = faultPointLabel(fault);
    const pair = pairs.find(({ firing }) => firing.faultPoint === faultPoint);
    if (pair === undefined) {
      return {
        faultPoint,
        fired: false,
        recovery: null,
        containerRestartMs: null,
        modelCallsBefore: null,
      };
    }
    const { firing, expiry } = pair;
    const restart = restarts.find((fired) => fired.faultPoint === faultPoint);
    return {
      faultPoint,
      fired: true,
      recovery:
        expiry === null
          ? { detectionMs: null, claimMs: null, rebuildMs: null, resumeMs: null }
          : recoveryAfter(expiry, firing.at, events, handoffTimes),
      containerRestartMs: restart?.containerRestartMs ?? null,
      modelCallsBefore: firing.modelCallsBefore,
    };
  });
  return { faults, unplannedTakeovers: unplannedExpiries.length };
}
