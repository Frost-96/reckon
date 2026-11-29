import {
  type FaultMode,
  faultModes,
  faultSettingsSchema,
  type MockConfigView,
  mockConfigViewSchema,
  type ServiceSettings,
  serviceSettingsOf,
  windowFaultModes,
} from "@reckon/business-mock/settings";
import type { z } from "zod";
import { configureBusinessMock, readBusinessMockConfig } from "./http.ts";

// Fault modes of the business mock a run is disturbed with, in the mock's own terms; a mode left
// out stays off.
export const businessFaultsSchema = faultSettingsSchema.partial();

export type BusinessFaults = z.output<typeof businessFaultsSchema>;
export type BusinessFaultMode = FaultMode;

export interface BusinessFaultReport {
  mode: BusinessFaultMode;
  setting: NonNullable<BusinessFaults[BusinessFaultMode]>;
  // Whether the mode disturbed the run: a request of the run opened its window, or every
  // connection it was to drop was dropped. A run the fault never reached proves nothing.
  hit: boolean;
  // When the window opened, by the business mock's clock; null for a mode without a window.
  openedAt: string | null;
}

function configured(faults: BusinessFaults): boolean {
  return faultModes.some((mode) => faults[mode] !== undefined);
}

async function readConfig(businessMockUrl: string): Promise<MockConfigView> {
  return mockConfigViewSchema.parse(await readBusinessMockConfig(businessMockUrl));
}

// Sets the run's fault modes on the freshly reset business mock, and returns everything the mock
// is then set to (its mode and fault settings), for the run's record.
export async function applyBusinessFaults(
  businessMockUrl: string,
  faults: BusinessFaults,
): Promise<ServiceSettings> {
  if (configured(faults)) {
    await configureBusinessMock(businessMockUrl, faults);
  }
  return serviceSettingsOf(await readConfig(businessMockUrl));
}

export async function reportBusinessFaults(
  businessMockUrl: string,
  faults: BusinessFaults,
): Promise<BusinessFaultReport[]> {
  if (!configured(faults)) {
    return [];
  }
  const config = await readConfig(businessMockUrl);
  const reports: BusinessFaultReport[] = [];
  for (const mode of windowFaultModes) {
    const setting = faults[mode];
    if (setting !== undefined) {
      const openedAt = config[mode]?.openedAt ?? null;
      reports.push({ mode, setting, hit: openedAt !== null, openedAt });
    }
  }
  const drops = faults.dropConnectionAfterCommit;
  if (drops !== undefined) {
    // The config lists the drops still to come.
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
