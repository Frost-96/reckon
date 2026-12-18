import { type ExecutionDb, faultPointLabel, type PlannedFault } from "@reckon/kernel";
import { executorStarts, faultFirings, handoffs, leaseEvents, steps } from "@reckon/kernel/schema";
import { and, type Column, eq, gt, gte, lte, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { StallReport } from "./stall-report.ts";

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

const expired = alias(leaseEvents, "expired");
const claimed = alias(leaseEvents, "claimed");
const rebuilt = alias(leaseEvents, "rebuilt");
const resumed = alias(leaseEvents, "resumed");
const dead = alias(executorStarts, "dead");
const restarted = alias(executorStarts, "restarted");

function msBetween(from: Column, to: Column | SQL) {
  return sql<number | null>`(extract(epoch from ${to} - ${from}) * 1000)::float8`;
}

function eventOfTakeover(
  event: { taskId: Column; kind: Column; version: Column },
  kind: "claimed" | "rebuilt" | "resumed",
) {
  return and(
    eq(event.taskId, expired.taskId),
    eq(event.kind, kind),
    eq(event.version, sql`${expired.version} + 1`),
  );
}

export async function reportFaults(
  db: ExecutionDb,
  runId: string,
  faultPlan: readonly PlannedFault[],
): Promise<FaultReport[]> {
  const recoveries = await db
    .select({
      faultPoint: faultFirings.faultPoint,
      detectionMs: msBetween(faultFirings.firedAt, expired.at),
      claimMs: msBetween(expired.at, claimed.at),
      rebuildMs: msBetween(claimed.at, rebuilt.at),
      resumeMs: msBetween(rebuilt.at, sql`coalesce(${resumed.at}, ${handoffs.createdAt})`),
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
    .leftJoin(
      expired,
      and(
        eq(expired.taskId, faultFirings.taskId),
        eq(expired.kind, "expired"),
        eq(expired.owner, faultFirings.owner),
        gte(expired.at, faultFirings.firedAt),
      ),
    )
    .leftJoin(claimed, eventOfTakeover(claimed, "claimed"))
    .leftJoin(rebuilt, eventOfTakeover(rebuilt, "rebuilt"))
    .leftJoin(resumed, eventOfTakeover(resumed, "resumed"))
    .leftJoin(
      handoffs,
      and(eq(handoffs.taskId, rebuilt.taskId), gte(handoffs.createdAt, rebuilt.at)),
    )
    .where(eq(faultFirings.runId, runId));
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
  return faultPlan.map((fault) => {
    const faultPoint = faultPointLabel(fault);
    const recovery = recoveries.find((fired) => fired.faultPoint === faultPoint);
    if (recovery === undefined) {
      return {
        faultPoint,
        fired: false,
        recovery: null,
        containerRestartMs: null,
        modelCallsBefore: null,
      };
    }
    const { detectionMs, claimMs, rebuildMs, resumeMs, modelCallsBefore } = recovery;
    const restart = restarts.find((fired) => fired.faultPoint === faultPoint);
    return {
      faultPoint,
      fired: true,
      recovery: { detectionMs, claimMs, rebuildMs, resumeMs },
      containerRestartMs: restart?.containerRestartMs ?? null,
      modelCallsBefore,
    };
  });
}
