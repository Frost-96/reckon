import { sql } from "drizzle-orm";
import type { BusinessQueries } from "./db/database.ts";
import {
  type FaultWindowSetting,
  type idempotencyModes,
  mockConfig,
  type ResponseDelaySetting,
  type writeEndpoints,
} from "./db/schema.ts";

export type WriteEndpoint = (typeof writeEndpoints)[number];

// A fault mode that lasts a window of business time. The window opens with the first request in
// its scope after the mode is set, so it hits the run wherever that request comes in it.
export type FaultWindow<Setting extends FaultWindowSetting = FaultWindowSetting> = Setting & {
  // Null until a request in scope has arrived.
  openedAt: Date | null;
};

export interface MockConfig {
  scenarioSeed: string;
  idempotencyMode: (typeof idempotencyModes)[number];
  // ADR 0006: on by default, a write carrying a fee other than the current one is refused.
  checkFee: boolean;
  // Non-atomic processing time during which the idempotency key is in flight.
  processingDelayMs: number;
  // Fault mode "response lost": each endpoint listed commits its next write and then drops the
  // connection without answering. Taken off the list by that commit.
  dropConnectionAfterCommit: WriteEndpoint[];
  // Requests in scope are refused with 503 before any processing while the window is open.
  unavailability: FaultWindow | null;
  // Responses to requests in scope arriving while the window is open go out `delayMs` late.
  responseDelay: FaultWindow<ResponseDelaySetting> | null;
}

export type FaultMode = "unavailability" | "responseDelay";

export const defaultMockConfig: MockConfig = {
  scenarioSeed: "unseeded",
  idempotencyMode: "key",
  checkFee: true,
  processingDelayMs: 0,
  dropConnectionAfterCommit: [],
  unavailability: null,
  responseDelay: null,
};

function windowOf<Setting extends FaultWindowSetting>(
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
    unavailability: unavailability && {
      scope: unavailability.scope,
      durationMs: unavailability.durationMs,
    },
    unavailabilityOpenedAt: unavailability?.openedAt ?? null,
    responseDelay: responseDelay && {
      scope: responseDelay.scope,
      durationMs: responseDelay.durationMs,
      delayMs: responseDelay.delayMs,
    },
    responseDelayOpenedAt: responseDelay?.openedAt ?? null,
  };
  await db
    .insert(mockConfig)
    .values({ id: 1, ...row })
    .onConflictDoUpdate({ target: mockConfig.id, set: row });
}

// Opens the fault mode's window at `now` unless it is already open; returns when it opened.
// Concurrent first requests agree: the update sees whichever opening committed first.
export async function openFaultWindow(
  db: BusinessQueries,
  mode: FaultMode,
  now: Date,
): Promise<Date> {
  const column =
    mode === "unavailability"
      ? mockConfig.unavailabilityOpenedAt
      : mockConfig.responseDelayOpenedAt;
  const openedAt = sql`coalesce(${column}, ${now})`;
  const [opened] = await db
    .update(mockConfig)
    .set(
      mode === "unavailability"
        ? { unavailabilityOpenedAt: openedAt }
        : { responseDelayOpenedAt: openedAt },
    )
    .returning({ openedAt: column });
  if (opened?.openedAt == null) {
    throw new Error(`Opening the ${mode} window found no mock config`);
  }
  return opened.openedAt;
}
