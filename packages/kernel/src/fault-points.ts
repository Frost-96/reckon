import { z } from "zod";

export const faultPointNames = [
  "after_read_before_checkpoint",
  "after_prepared",
  "after_sent",
  "after_write_confirmed",
  "after_unknown",
  "mid_model_stream",
] as const;

export type FaultPoint =
  | { name: "after_read_before_checkpoint"; taskId: string; tool: string }
  | {
      name: "after_prepared" | "after_sent" | "after_write_confirmed" | "after_unknown";
      taskId: string;
      operation: string;
      operationId: string;
    }
  | { name: "mid_model_stream"; taskId: string };

export type FaultPointHook = (point: FaultPoint) => void | Promise<void>;

export const faultEffects = ["crash", "stall"] as const;

export type FaultEffect = (typeof faultEffects)[number];

export const plannedFaultSchema = z
  .object({
    point: z.enum(faultPointNames),
    target: z.string().min(1).optional(),
    effect: z.enum(faultEffects).optional(),
  })
  .strict();

export type PlannedFault = z.output<typeof plannedFaultSchema>;

export function faultPointLabel(fault: PlannedFault): string {
  return fault.target === undefined ? fault.point : `${fault.point}:${fault.target}`;
}

export function parseFaultPointLabel(label: string): PlannedFault {
  const separator = label.indexOf(":");
  return plannedFaultSchema.parse(
    separator === -1
      ? { point: label }
      : { point: label.slice(0, separator), target: label.slice(separator + 1) },
  );
}

export function reachesPlannedFault(point: FaultPoint, fault: PlannedFault): boolean {
  if (point.name !== fault.point) {
    return false;
  }
  switch (point.name) {
    case "after_read_before_checkpoint":
      return fault.target === undefined || fault.target === point.tool;
    case "mid_model_stream":
      return fault.target === undefined;
    default:
      return fault.target === undefined || fault.target === point.operation;
  }
}
