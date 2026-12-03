import { writeEndpoints } from "@reckon/business-mock/schema";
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
import { z } from "zod";
import { configureBusinessMock, readBusinessMockConfig, readHeldWrites } from "./http.ts";

const heldWritesSchema = z.array(
  z.object({ endpoint: z.enum(writeEndpoints), clientRef: z.string() }).strict(),
);

export const businessFaultsSchema = faultSettingsSchema.partial();

export type BusinessFaults = z.output<typeof businessFaultsSchema>;
export type BusinessFaultMode = FaultMode;

export interface BusinessFaultReport {
  mode: BusinessFaultMode;
  setting: NonNullable<BusinessFaults[BusinessFaultMode]>;
  hit: boolean;
  openedAt: string | null;
}

function configured(faults: BusinessFaults): boolean {
  return faultModes.some((mode) => faults[mode] !== undefined);
}

async function readConfig(businessMockUrl: string): Promise<MockConfigView> {
  return mockConfigViewSchema.parse(await readBusinessMockConfig(businessMockUrl));
}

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
    const pending = new Set(config.dropConnectionAfterCommit);
    reports.push({
      mode: "dropConnectionAfterCommit",
      setting: drops,
      hit: drops.every((endpoint) => !pending.has(endpoint)),
      openedAt: null,
    });
  }
  const late = faults.lateCommit;
  if (late !== undefined) {
    const pending = new Set(config.lateCommit);
    const stillHeld = new Set(
      heldWritesSchema.parse(await readHeldWrites(businessMockUrl)).map((write) => write.endpoint),
    );
    reports.push({
      mode: "lateCommit",
      setting: late,
      hit: late.every((endpoint) => !pending.has(endpoint) && !stillHeld.has(endpoint)),
      openedAt: null,
    });
  }
  return reports;
}
