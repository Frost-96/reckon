import { faultScopes, writeEndpoints } from "@reckon/business-mock/schema";
import { z } from "zod";
import { configureBusinessMock, readBusinessMockConfig } from "./http.ts";

// Fault modes of the business mock a run is disturbed with. The window modes last a window of
// business time that opens with the first request in their scope.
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
    // The next committed write to each of these endpoints loses its response: the mock drops the
    // connection instead of answering.
    dropConnectionAfterCommit: z.array(z.enum(writeEndpoints)).min(1).optional(),
  })
  .strict();

export type BusinessFaults = z.output<typeof businessFaultsSchema>;
const businessFaultModes = [
  "unavailability",
  "responseDelay",
  "dropConnectionAfterCommit",
] as const;
export type BusinessFaultMode = (typeof businessFaultModes)[number];

export interface BusinessFaultReport {
  mode: BusinessFaultMode;
  setting: NonNullable<BusinessFaults[BusinessFaultMode]>;
  // Whether the mode disturbed the run: a request of the run opened its window, or every
  // connection it was to drop was dropped. A run the fault never reached proves nothing.
  hit: boolean;
  // When the window opened, by the business mock's clock; null for a mode without a window.
  openedAt: string | null;
}

const configuredWindow = z.object({ openedAt: z.string().nullable() }).loose().nullable();
const mockConfigView = z
  .object({
    unavailability: configuredWindow,
    responseDelay: configuredWindow,
    // The endpoints whose drop is still to come.
    dropConnectionAfterCommit: z.array(z.string()),
  })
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
  const reports: BusinessFaultReport[] = [];
  for (const mode of ["unavailability", "responseDelay"] as const) {
    const setting = faults[mode];
    if (setting !== undefined) {
      const openedAt = config[mode]?.openedAt ?? null;
      reports.push({ mode, setting, hit: openedAt !== null, openedAt });
    }
  }
  const drops = faults.dropConnectionAfterCommit;
  if (drops !== undefined) {
    const pending = new Set(config.dropConnectionAfterCommit);
    reports.push({
      mode: "dropConnectionAfterCommit",
      setting: drops,
      hit: drops.every((endpoint) => !pending.has(endpoint)),
      openedAt: null,
    });
  }
  return reports;
}
