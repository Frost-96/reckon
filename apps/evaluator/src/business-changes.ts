import { setTimeout as sleep } from "node:timers/promises";
import type { BusinessChange } from "@reckon/business-mock/business-changes";
import {
  type ExecutionDb,
  type FaultFiring,
  listFaultFirings,
  listLeaseEvents,
} from "@reckon/kernel";
import { sql } from "drizzle-orm";
import { changeBusinessMock } from "./http.ts";

// 故障期间业务状态变化: someone else changes the business data while the task's executor is down.
// The changes go in through the business mock's admin interface as soon as the run's first
// planned fault has fired, before the watchdog can find the dead holder's lease run out.

export interface BusinessChangeReport {
  changes: BusinessChange[];
  // Made once a planned fault fired, by the execution database's clock; null if never made.
  madeAt: string | null;
  // Made before a peer claimed the task to recover it, so the recovery could see them. Changes
  // that never came, or came too late, prove nothing about recovery.
  beforeTakeover: boolean;
}

export interface BusinessChangesDuringFault {
  // Stops waiting for a fault, and reports.
  finish(): Promise<BusinessChangeReport>;
}

const pollIntervalMs = 10;

export function changeBusinessDuringFault(
  executionDb: ExecutionDb,
  businessMockUrl: string,
  runId: string,
  changes: BusinessChange[],
): BusinessChangesDuringFault {
  let finished = false;
  const watching = (async (): Promise<{ firing: FaultFiring; madeAt: Date } | undefined> => {
    if (changes.length === 0) {
      return undefined;
    }
    while (!finished) {
      const [firing] = await listFaultFirings(executionDb, runId);
      if (firing !== undefined) {
        await changeBusinessMock(businessMockUrl, { changes });
        return { firing, madeAt: await databaseNow(executionDb) };
      }
      await sleep(pollIntervalMs);
    }
    return undefined;
  })();
  // A failure surfaces from finish(), not as an unhandled rejection meanwhile.
  watching.catch(() => {});
  return {
    async finish() {
      finished = true;
      const made = await watching;
      if (made === undefined) {
        return { changes, madeAt: null, beforeTakeover: false };
      }
      const { firing, madeAt } = made;
      const takeover = (await listLeaseEvents(executionDb, firing.taskId)).find(
        (event) => event.kind === "claimed" && event.at > firing.firedAt,
      );
      return {
        changes,
        madeAt: madeAt.toISOString(),
        beforeTakeover: takeover !== undefined && madeAt < takeover.at,
      };
    },
  };
}

async function databaseNow(db: ExecutionDb): Promise<Date> {
  const result = await db.execute<{ now: Date }>(sql`select now() as now`);
  const now = result.rows[0]?.now;
  if (now === undefined) {
    throw new Error("The execution database did not tell the time");
  }
  return new Date(now);
}
