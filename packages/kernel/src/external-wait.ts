import type { BusinessClock } from "./business-clock.ts";
import type { ExecutionDb } from "./db/database.ts";
import { externalWaitExceeded, type HandoffContext, handOff, retriesExhausted } from "./handoff.ts";
import { checkpoint, releaseLeases } from "./lease.ts";
import type { ExternalWait } from "./retry.ts";
import { appendUserVisibleMessage } from "./tasks.ts";

// Long unavailability (长时间不可用): see the ExternalWait policy in retry.ts.

// Told to the customer once per turn, when the turn first goes to wait.
export const waitingNotice = "业务系统暂时无法访问，正在等待外部服务恢复，恢复后会继续为您办理。";

export interface ExternalWaitContext extends HandoffContext {
  db: ExecutionDb;
  clock: BusinessClock;
  externalWait: ExternalWait;
}

// Gives up the lease to wait for the business service, or hands the task off once the turn has
// waited its longest. `noticeSeq` is a seq no step of the task takes, for the notice.
export async function waitForBusinessService(
  context: ExternalWaitContext,
  noticeSeq: number,
): Promise<"waiting_external" | "handed_off"> {
  const { db, lease, externalWait } = context;
  const now = context.clock.now().getTime();
  const since = lease.externalWaitSince?.getTime() ?? now;
  const giveUpAt = since + externalWait.maxWaitMs;
  return checkpoint(db, lease, async (tx) => {
    if (now >= giveUpAt) {
      await handOff(tx, context, externalWaitExceeded, retriesExhausted);
      return "handed_off";
    }
    if (lease.externalWaitSince === null) {
      await appendUserVisibleMessage(tx, {
        taskId: lease.taskId,
        turn: lease.turn,
        seq: noticeSeq,
        role: "agent",
        content: waitingNotice,
        payload: { kind: "waiting_external" },
      });
    }
    const waits = lease.externalWaits + 1;
    const delay = Math.min(
      externalWait.initialProbeDelayMs * externalWait.probeBackoffMultiplier ** (waits - 1),
      externalWait.maxProbeDelayMs,
    );
    // The last probe comes when the longest wait is up, so a service still down is found then.
    const nextProbeAt = new Date(Math.min(now + delay, giveUpAt));
    await releaseLeases(tx, [lease.taskId], {
      state: "WAITING_EXTERNAL",
      needsRecovery: true,
      externalWaitSince: new Date(since),
      externalWaits: waits,
      nextProbeAt,
    });
    return "waiting_external";
  });
}
