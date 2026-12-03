import { z } from "zod";

export const logicalClockSchema = z
  .object({
    rate: z.number().min(1),
    realStart: z.iso.datetime({ offset: true }),
    logicalStart: z.iso.datetime({ offset: true }),
  })
  .strict();

export type LogicalClock = z.output<typeof logicalClockSchema>;

export function startLogicalClock(rate: number, at: Date = new Date()): LogicalClock {
  return { rate, realStart: at.toISOString(), logicalStart: at.toISOString() };
}

export function logicalTime(clock: LogicalClock | null | undefined, real: Date): Date {
  if (clock == null) {
    return real;
  }
  const elapsed = real.getTime() - Date.parse(clock.realStart);
  return new Date(Date.parse(clock.logicalStart) + elapsed * clock.rate);
}

export function realDuration(clock: LogicalClock | null | undefined, ms: number): number {
  return clock == null ? ms : ms / clock.rate;
}

export function businessDuration(clock: LogicalClock | null | undefined, realMs: number): number {
  return clock == null ? realMs : realMs * clock.rate;
}
