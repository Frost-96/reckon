import { setTimeout as sleep } from "node:timers/promises";
import { canonicalHash, canonicalJson } from "@reckon/shared";
import { and, eq, sql } from "drizzle-orm";
import { businessTime, type MockConfig, readMockConfig, type WriteEndpoint } from "./config.ts";
import type { BusinessDb, BusinessTx } from "./db/database.ts";
import { idempotencyKeys } from "./db/schema.ts";
import { Rejection } from "./errors.ts";
import { takeOneShotFault } from "./faults.ts";

export interface WriteRequest {
  endpoint: WriteEndpoint;
  clientRef: string;
  key: string | undefined;
  parameters: unknown;
  deadline: Date;
}

export interface WriteResult {
  statusCode: number;
  body: unknown;
}

export interface WriteOutcome extends WriteResult {
  replayed: boolean;
  dropConnection: boolean;
}

export type PerformWrite = (tx: BusinessTx, config: MockConfig) => Promise<WriteResult>;

export async function runWrite(
  db: BusinessDb,
  now: () => Date,
  request: WriteRequest,
  perform: PerformWrite,
): Promise<WriteOutcome> {
  const { endpoint, deadline } = request;
  return db.transaction(async (tx) => {
    const config = await readMockConfig(tx);
    refuseAfterDeadline(businessTime(config, now), deadline);
    const claim = config.idempotencyMode === "key" ? await claimKey(tx, request) : unkeyed;
    if ("replay" in claim) {
      return { ...claim.replay, replayed: true, dropConnection: false };
    }
    if (config.processingDelayMs > 0) {
      await sleep(config.processingDelayMs);
    }
    const result = await perform(tx, config);
    refuseAfterDeadline(businessTime(config, now), deadline);
    await claim.register(result);
    return {
      ...result,
      replayed: false,
      dropConnection: await takeOneShotFault(tx, "dropConnectionAfterCommit", endpoint),
    };
  });
}

type KeyClaim = { replay: WriteResult } | { register(result: WriteResult): Promise<void> };

const unkeyed: KeyClaim = { register: async () => {} };

async function claimKey(tx: BusinessTx, request: WriteRequest): Promise<KeyClaim> {
  const { endpoint, key } = request;
  if (key === undefined || key === "") {
    throw new Rejection(400, "IDEMPOTENCY_KEY_REQUIRED", "Send an Idempotency-Key header");
  }
  const lock = await tx.execute<{ locked: boolean }>(
    sql`select pg_try_advisory_xact_lock(hashtextextended(${canonicalJson([endpoint, key])}, 0)) as locked`,
  );
  if (lock.rows[0]?.locked !== true) {
    throw new Rejection(
      409,
      "IDEMPOTENCY_CONCURRENT_REQUEST",
      "A request with this idempotency key is still being processed",
    );
  }
  const requestHash = canonicalHash(request.parameters);
  const [registered] = await tx
    .select()
    .from(idempotencyKeys)
    .where(and(eq(idempotencyKeys.endpoint, endpoint), eq(idempotencyKeys.key, key)));
  if (registered === undefined) {
    return {
      register: async (result) => {
        await tx.insert(idempotencyKeys).values({
          endpoint,
          key,
          requestHash,
          statusCode: result.statusCode,
          response: result.body,
        });
      },
    };
  }
  if (registered.requestHash !== requestHash) {
    throw new Rejection(
      422,
      "IDEMPOTENCY_KEY_PARAMETER_MISMATCH",
      "This idempotency key was used with different parameters",
    );
  }
  return { replay: { statusCode: registered.statusCode, body: registered.response } };
}

function refuseAfterDeadline(at: Date, deadline: Date): void {
  if (at.getTime() > deadline.getTime()) {
    throw new Rejection(
      422,
      "DEADLINE_EXCEEDED",
      `The request's deadline ${deadline.toISOString()} passed before it could be committed`,
    );
  }
}
