import { logicalClockSchema } from "@reckon/shared";
import { z } from "zod";
import { faultScopes, idempotencyModes, writeEndpoints } from "./db/schema.ts";
import { timestamp } from "./errors.ts";

// The mock's switches and fault modes as its admin interface sets and shows them. The evaluator
// imports these, so a run sets, reads and records them in the mock's own terms.

const faultWindow = {
  scope: z.enum(faultScopes),
  // Business time, so a logical clock stretches or compresses it like the rest of business time.
  durationMs: z.int().positive(),
};

// Each fault mode is its own field. A window mode lasts a window of business time that opens with
// the first request in its scope after the mode is set, so it hits a run wherever that comes.
export const faultSettingsSchema = z
  .object({
    // Requests in scope are refused with 503 before any processing.
    unavailability: z.object(faultWindow).strict(),
    // Responses to requests in scope go out `delayMs` late (a write has committed by then).
    responseDelay: z.object({ ...faultWindow, delayMs: z.int().positive() }).strict(),
    // Each endpoint listed commits its next write and then drops the connection without
    // answering: the response is lost.
    dropConnectionAfterCommit: z.array(z.enum(writeEndpoints)),
  })
  .strict();

export type FaultSettings = z.output<typeof faultSettingsSchema>;
export type FaultMode = keyof FaultSettings;
export const faultModes = [
  "unavailability",
  "responseDelay",
  "dropConnectionAfterCommit",
] as const satisfies readonly FaultMode[];
export const windowFaultModes = [
  "unavailability",
  "responseDelay",
] as const satisfies readonly FaultMode[];
export type WindowFaultMode = (typeof windowFaultModes)[number];
export type UnavailabilitySetting = FaultSettings["unavailability"];
export type ResponseDelaySetting = FaultSettings["responseDelay"];

const switches = {
  idempotencyMode: z.enum(idempotencyModes),
  // ADR 0006: on by default, a write carrying a fee other than the current one is refused.
  checkFee: z.boolean(),
  // Non-atomic processing time during which the idempotency key is in flight.
  processingDelayMs: z.int().nonnegative(),
  // The run's logical clock (ADR 0002): business time (fault windows, deadlines, the aftersales
  // window) follows it. Null, the default, keeps business time on the wall clock.
  clock: logicalClockSchema.nullable(),
};

const { unavailability, responseDelay, dropConnectionAfterCommit } = faultSettingsSchema.shape;

// PATCH /admin/config: any switches and fault modes. Null switches a window mode off; setting one
// again starts a fresh window.
export const configPatchSchema = z
  .object({
    ...switches,
    unavailability: unavailability.nullable(),
    responseDelay: responseDelay.nullable(),
    dropConnectionAfterCommit,
  })
  .partial()
  .strict();

// The business service's mode and fault settings, what a run records it was disturbed with.
export const serviceSettingsSchema = configPatchSchema.required();
export type ServiceSettings = z.output<typeof serviceSettingsSchema>;

// When a window opened by the mock's clock; null until a request in scope arrived.
const openedAt = { openedAt: timestamp.nullable() };

// GET /admin/config, as JSON. `dropConnectionAfterCommit` lists the drops still to come.
export const mockConfigViewSchema = z
  .object({
    scenarioSeed: z.string(),
    ...switches,
    unavailability: unavailability.extend(openedAt).nullable(),
    responseDelay: responseDelay.extend(openedAt).nullable(),
    dropConnectionAfterCommit,
  })
  .strict();
export type MockConfigView = z.output<typeof mockConfigViewSchema>;

// The settings in a config view: without the scenario seed and the state of the windows.
export function serviceSettingsOf(view: MockConfigView): ServiceSettings {
  const { scenarioSeed: _, unavailability, responseDelay, ...rest } = view;
  return {
    ...rest,
    unavailability: unavailability && withoutOpenedAt(unavailability),
    responseDelay: responseDelay && withoutOpenedAt(responseDelay),
  };
}

// A fault window's setting, without when it opened.
export function withoutOpenedAt<Window extends { openedAt: unknown }>({
  openedAt: _,
  ...setting
}: Window): Omit<Window, "openedAt"> {
  return setting;
}
