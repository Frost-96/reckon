import { arms } from "@reckon/kernel";
import { z } from "zod";

export const faultConditions = [
  "no_fault",
  "brief_unavailability",
  "crash_after_reads",
  "lost_response",
  "late_commit",
  "crash_between_writes",
  "prolonged_unavailability",
  "business_change",
  "stall",
  "lost_response_own_application",
] as const;
export type FaultCondition = (typeof faultConditions)[number];

export const outcomeCategories = [
  "auto_completed",
  "reconfirmed",
  "stopped",
  "handed_off",
] as const;
export type OutcomeCategory = (typeof outcomeCategories)[number];

export const runModelKinds = ["scripted", "replay", "real"] as const;
export type RunModelKind = (typeof runModelKinds)[number];

export const replanningKinds = ["no_confirmation", "kept", "deviated", "no_write"] as const;

const count = z.int().nonnegative();
const ms = z.number().nonnegative().nullable();

export const businessModeSchema = z
  .object({ idempotency: z.string().min(1), feeCheck: z.boolean() })
  .strict();
export type BusinessMode = z.output<typeof businessModeSchema>;

export const recoveryRecordSchema = z
  .object({
    faultPoint: z.string().min(1),
    detectionMs: ms,
    claimMs: ms,
    rebuildMs: ms,
    resumeMs: ms,
    containerRestartMs: ms,
    modelCallsBefore: count.nullable(),
  })
  .strict();
export type RecoveryRecord = z.output<typeof recoveryRecordSchema>;

export const runRecordSchema = z
  .object({
    runId: z.uuid(),
    scenario: z.string().min(1),
    shouldComplete: z.boolean(),
    arm: z.enum(arms),
    condition: z.enum(faultConditions),
    businessMode: businessModeSchema,
    model: z.enum(runModelKinds),
    repetition: z.int().positive(),
    demo: z.boolean(),
    voided: z.object({ turn: z.int(), modelCall: z.int() }).strict().nullable(),
    triggered: z.boolean(),
    outcome: z
      .object({
        expected: z.enum(outcomeCategories),
        actual: z.enum(outcomeCategories).nullable(),
      })
      .strict(),
    businessCorrect: z.boolean(),
    duplicateWrites: count,
    wrongWrites: count,
    toldFailedButWritten: count,
    handoffConsistent: z.boolean().nullable(),
    recoveries: z.array(recoveryRecordSchema),
    modelCalls: count,
    inputTokens: count.nullable(),
    outputTokens: count.nullable(),
    repeatedModelCalls: count,
    repeatedToolCalls: count,
    recheckReads: count,
    durationMs: z.number().nonnegative(),
    replanning: z.array(z.enum(replanningKinds)),
    problems: z.array(z.string()),
    runError: z.string().nullable(),
  })
  .strict();
export type RunRecord = z.output<typeof runRecordSchema>;
