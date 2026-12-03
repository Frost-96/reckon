import { logicalTime } from "@reckon/shared";
import { sql } from "drizzle-orm";
import type { BusinessQueries } from "./db/database.ts";
import { mockConfig, type writeEndpoints } from "./db/schema.ts";
import {
  type ResponseDelaySetting,
  type ServiceSettings,
  type UnavailabilitySetting,
  type WindowFaultMode,
  withoutOpenedAt,
} from "./settings.ts";

export type WriteEndpoint = (typeof writeEndpoints)[number];

// A fault mode that lasts a window of business time. The window opens with the first request in
// its scope after the mode is set, so it hits the run wherever that request comes in it.
export type FaultWindow<Setting extends UnavailabilitySetting = UnavailabilitySetting> = Setting & {
  // Null until a request in scope has arrived.
  openedAt: Date | null;
};

// The switches and fault modes (see settings.ts), with the state of the fault windows.
export interface MockConfig extends Omit<ServiceSettings, WindowFaultMode> {
  scenarioSeed: string;
  unavailability: FaultWindow | null;
  responseDelay: FaultWindow<ResponseDelaySetting> | null;
}

export const defaultMockConfig: MockConfig = {
  scenarioSeed: "unseeded",
  idempotencyMode: "key",
  checkFee: true,
  processingDelayMs: 0,
  clock: null,
  dropConnectionAfterCommit: [],
  unavailability: null,
  responseDelay: null,
};

// Where each window mode's opening is stored, next to its setting.
const openedAtColumns = {
  unavailability: "unavailabilityOpenedAt",
  responseDelay: "responseDelayOpenedAt",
} as const satisfies Record<WindowFaultMode, keyof typeof mockConfig.$inferSelect>;

function windowOf<Setting extends UnavailabilitySetting>(
  setting: Setting | null,
  openedAt: Date | null,
): FaultWindow<Setting> | null {
  return setting === null ? null : { ...setting, openedAt };
}

export async function readMockConfig(db: BusinessQueries): Promise<MockConfig> {
  const [row] = await db.select().from(mockConfig);
  if (row === undefined) {
    return defaultMockConfig;
  }
  const {
    id: _id,
    unavailability,
    unavailabilityOpenedAt,
    responseDelay,
    responseDelayOpenedAt,
    ...config
  } = row;
  return {
    ...config,
    unavailability: windowOf(unavailability, unavailabilityOpenedAt),
    responseDelay: windowOf(responseDelay, responseDelayOpenedAt),
  };
}

export async function writeMockConfig(db: BusinessQueries, config: MockConfig): Promise<void> {
  const { unavailability, responseDelay, ...settings } = config;
  const row = {
    ...settings,
    unavailability: unavailability && withoutOpenedAt(unavailability),
    unavailabilityOpenedAt: unavailability?.openedAt ?? null,
    responseDelay: responseDelay && withoutOpenedAt(responseDelay),
    responseDelayOpenedAt: responseDelay?.openedAt ?? null,
  };
  await db
    .insert(mockConfig)
    .values({ id: 1, ...row })
    .onConflictDoUpdate({ target: mockConfig.id, set: row });
}

// Business time: the real time `now` gives, on the logical clock of the config.
export function businessTime(config: Pick<MockConfig, "clock">, now: () => Date): Date {
  return logicalTime(config.clock, now());
}

// Opens the fault mode's window at `now` unless it is already open; returns when it opened.
// Concurrent first requests agree: the update sees whichever opening committed first.
export async function openFaultWindow(
  db: BusinessQueries,
  mode: WindowFaultMode,
  now: Date,
): Promise<Date> {
  const key = openedAtColumns[mode];
  const column = mockConfig[key];
  const [opened] = await db
    .update(mockConfig)
    .set({ [key]: sql`coalesce(${column}, ${now})` })
    .returning({ openedAt: column });
  if (opened?.openedAt == null) {
    throw new Error(`Opening the ${mode} window found no mock config`);
  }
  return opened.openedAt;
}
