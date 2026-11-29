import { faultScopes } from "@reckon/business-mock/schema";
import { z } from "zod";
import { configureBusinessMock, readBusinessMockConfig } from "./http.ts";

// Fault modes of the business mock a run is disturbed with, each over a window of business time
// that opens with the first request in its scope.
const faultWindow = {
  scope: z.enum(faultScopes),
  durationMs: z.int().positive(),
};

export const businessFaultsSchema = z
  .object({
    // Requests in scope are answered 503 before any processing.
    unavailability: z.object(faultWindow).strict().optional(),
    // Responses to requests in scope go out `delayMs` late (a write commits first).
    responseDelay: z
      .object({ ...faultWindow, delayMs: z.int().positive() })
      .strict()
      .optional(),
  })
  .strict();

export type BusinessFaults = z.output<typeof businessFaultsSchema>;
const businessFaultModes = ["unavailability", "responseDelay"] as const;
export type BusinessFaultMode = (typeof businessFaultModes)[number];

export interface BusinessFaultReport {
  mode: BusinessFaultMode;
  setting: NonNullable<BusinessFaults[BusinessFaultMode]>;
  // Whether a request of the run came in while the mode was set: its window opened. A run the
  // fault never reached proves nothing about riding it out.
  hit: boolean;
  // By the business mock's clock.
  openedAt: string | null;
}

const configuredWindow = z.object({ openedAt: z.string().nullable() }).loose().nullable();
const mockConfigView = z
  .object({ unavailability: configuredWindow, responseDelay: configuredWindow })
  .loose();

// Sets the run's fault modes on the freshly reset business mock.
export async function applyBusinessFaults(
  businessMockUrl: string,
  faults: BusinessFaults,
): Promise<void> {
  if (businessFaultModes.some((mode) => faults[mode] !== undefined)) {
    await configureBusinessMock(businessMockUrl, faults);
  }
}

export async function reportBusinessFaults(
  businessMockUrl: string,
  faults: BusinessFaults,
): Promise<BusinessFaultReport[]> {
  if (businessFaultModes.every((mode) => faults[mode] === undefined)) {
    return [];
  }
  const config = mockConfigView.parse(await readBusinessMockConfig(businessMockUrl));
  return businessFaultModes.flatMap((mode) => {
    const setting = faults[mode];
    if (setting === undefined) {
      return [];
    }
    const openedAt = config[mode]?.openedAt ?? null;
    return [{ mode, setting, hit: openedAt !== null, openedAt }];
  });
}
