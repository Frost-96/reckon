import { setTimeout as sleep } from "node:timers/promises";
import { type LogicalClock, logicalTime, realDuration } from "@reckon/shared";

// Business time (ADR 0002) as an executor reads it for one task: the logical clock of the task's
// run. Write deadlines, backoffs and waits for the external service count it; leases and
// heartbeats never do, they stay on the database's real time.
export interface BusinessClock {
  now(): Date;
  // Waits out `ms` of business time: at rate k, a k-th of it in real time.
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  // Waits until business time reaches `at` (epoch milliseconds).
  waitUntil(at: number, signal: AbortSignal): Promise<void>;
}

// `realNow` gives the real time the logical clock is read at; without a clock, business time is
// whatever `realNow` gives.
export function businessClock(
  clock: LogicalClock | null | undefined,
  realNow: () => Date = () => new Date(),
): BusinessClock {
  const now = () => logicalTime(clock, realNow());
  return {
    now,
    async sleep(ms, signal) {
      await sleep(realDuration(clock, ms), undefined, { signal });
    },
    async waitUntil(at, signal) {
      for (let remaining = at - now().getTime(); remaining > 0; ) {
        await sleep(realDuration(clock, remaining), undefined, { signal });
        remaining = at - now().getTime();
      }
    },
  };
}
