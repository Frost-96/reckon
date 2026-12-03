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

export interface BusinessChangeReport {
  changes: BusinessChange[];
  madeAt: string | null;
  beforeTakeover: boolean;
}

export interface BusinessChangesDuringFault {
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
