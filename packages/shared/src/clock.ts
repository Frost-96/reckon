import { z } from "zod";

// The logical clock (ADR 0002) for business time: T0 + (t − R0) × k, where t is the real time.
// A run defines it, and its executors and the business service share the definition, so write
// deadlines, 503 windows, backoffs and waits all count the same business time. Leases and
// heartbeats never use it: they stay on the database's real time.
export const logicalClockSchema = z
  .object({
    // k: business milliseconds per real millisecond. At least 1, so waiting out a span of
    // business time never takes longer in real time than the span itself.
    rate: z.number().min(1),
    // R0 and T0: the real instant at which the business clock read `logicalStart`.
    realStart: z.iso.datetime({ offset: true }),
    logicalStart: z.iso.datetime({ offset: true }),
  })
  .strict();

export type LogicalClock = z.output<typeof logicalClockSchema>;

// A clock reading business time at `rate` times real time, which it equals at `at`.
export function startLogicalClock(rate: number, at: Date = new Date()): LogicalClock {
  return { rate, realStart: at.toISOString(), logicalStart: at.toISOString() };
}

// Business time at the real instant `real`; without a logical clock it is the real time.
export function logicalTime(clock: LogicalClock | null | undefined, real: Date): Date {
  if (clock == null) {
    return real;
  }
  const elapsed = real.getTime() - Date.parse(clock.realStart);
  return new Date(Date.parse(clock.logicalStart) + elapsed * clock.rate);
}

// How many real milliseconds `ms` of business time take.
export function realDuration(clock: LogicalClock | null | undefined, ms: number): number {
  return clock == null ? ms : ms / clock.rate;
}
