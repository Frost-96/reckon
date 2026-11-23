import type { BusinessQueries } from "./db/database.ts";
import { type idempotencyModes, mockConfig, type writeEndpoints } from "./db/schema.ts";

export type WriteEndpoint = (typeof writeEndpoints)[number];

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
}

export const defaultMockConfig: MockConfig = {
  scenarioSeed: "unseeded",
  idempotencyMode: "key",
  checkFee: true,
  processingDelayMs: 0,
  dropConnectionAfterCommit: [],
};

export async function readMockConfig(db: BusinessQueries): Promise<MockConfig> {
  const [row] = await db.select().from(mockConfig);
  if (row === undefined) {
    return defaultMockConfig;
  }
  const { id: _id, ...config } = row;
  return config;
}

export async function writeMockConfig(db: BusinessQueries, config: MockConfig): Promise<void> {
  await db
    .insert(mockConfig)
    .values({ id: 1, ...config })
    .onConflictDoUpdate({ target: mockConfig.id, set: config });
}
