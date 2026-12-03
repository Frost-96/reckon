import { logicalClockSchema } from "@reckon/shared";
import { z } from "zod";
import { faultScopes, idempotencyModes, writeEndpoints } from "./db/schema.ts";
import { timestamp } from "./errors.ts";

const faultWindow = {
  scope: z.enum(faultScopes),
  durationMs: z.int().positive(),
};

export const faultSettingsSchema = z
  .object({
    unavailability: z.object(faultWindow).strict(),
    responseDelay: z.object({ ...faultWindow, delayMs: z.int().positive() }).strict(),
    dropConnectionAfterCommit: z.array(z.enum(writeEndpoints)),
    lateCommit: z.array(z.enum(writeEndpoints)),
  })
  .strict();

export type FaultSettings = z.output<typeof faultSettingsSchema>;
export type FaultMode = keyof FaultSettings;
export const faultModes = [
  "unavailability",
  "responseDelay",
  "dropConnectionAfterCommit",
  "lateCommit",
] as const satisfies readonly FaultMode[];
export const windowFaultModes = [
  "unavailability",
  "responseDelay",
] as const satisfies readonly FaultMode[];
export type WindowFaultMode = (typeof windowFaultModes)[number];
export type UnavailabilitySetting = FaultSettings["unavailability"];
export type ResponseDelaySetting = FaultSettings["responseDelay"];

export type IdempotencyMode = (typeof idempotencyModes)[number];

const switches = {
  idempotencyMode: z.enum(idempotencyModes),
  checkFee: z.boolean(),
  processingDelayMs: z.int().nonnegative(),
  clock: logicalClockSchema.nullable(),
};

const { unavailability, responseDelay, dropConnectionAfterCommit, lateCommit } =
  faultSettingsSchema.shape;

export const configPatchSchema = z
  .object({
    ...switches,
    unavailability: unavailability.nullable(),
    responseDelay: responseDelay.nullable(),
    dropConnectionAfterCommit,
    lateCommit,
  })
  .partial()
  .strict();

export const serviceSettingsSchema = configPatchSchema.required();
export type ServiceSettings = z.output<typeof serviceSettingsSchema>;

const openedAt = { openedAt: timestamp.nullable() };

export const mockConfigViewSchema = z
  .object({
    scenarioSeed: z.string(),
    ...switches,
    unavailability: unavailability.extend(openedAt).nullable(),
    responseDelay: responseDelay.extend(openedAt).nullable(),
    dropConnectionAfterCommit,
    lateCommit,
  })
  .strict();
export type MockConfigView = z.output<typeof mockConfigViewSchema>;

export function serviceSettingsOf(view: MockConfigView): ServiceSettings {
  const { scenarioSeed: _, unavailability, responseDelay, ...rest } = view;
  return {
    ...rest,
    unavailability: unavailability && withoutOpenedAt(unavailability),
    responseDelay: responseDelay && withoutOpenedAt(responseDelay),
  };
}

export function withoutOpenedAt<Window extends { openedAt: unknown }>({
  openedAt: _,
  ...setting
}: Window): Omit<Window, "openedAt"> {
  return setting;
}
