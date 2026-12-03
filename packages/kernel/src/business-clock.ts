import { setTimeout as sleep } from "node:timers/promises";
import { businessDuration, type LogicalClock, logicalTime, realDuration } from "@reckon/shared";

export interface BusinessClock {
  now(): Date;
  afterReal(realMs: number, from?: Date): Date;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  waitUntil(at: number, signal: AbortSignal): Promise<void>;
}

export function businessClock(
  clock: LogicalClock | null | undefined,
  realNow: () => Date = () => new Date(),
): BusinessClock {
  const now = () => logicalTime(clock, realNow());
  return {
    now,
    afterReal(realMs, from = now()) {
      return new Date(from.getTime() + businessDuration(clock, realMs));
    },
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
