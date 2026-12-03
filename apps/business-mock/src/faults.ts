import { setTimeout as sleep } from "node:timers/promises";
import { and, eq, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  businessTime,
  type FaultWindow,
  type MockConfig,
  openFaultWindow,
  readMockConfig,
  type WriteEndpoint,
} from "./config.ts";
import type { BusinessDb, BusinessTx } from "./db/database.ts";
import { type faultScopes, mockConfig } from "./db/schema.ts";
import type { WindowFaultMode } from "./settings.ts";

type FaultScope = (typeof faultScopes)[number];
type RequestKind = "reads" | "writes";

function requestKind(request: FastifyRequest): RequestKind | undefined {
  const route = request.routeOptions.url;
  if (route === undefined || route === "/health" || route.startsWith("/admin")) {
    return undefined;
  }
  return request.method === "GET" ? "reads" : "writes";
}

function inScope(scope: FaultScope, kind: RequestKind): boolean {
  return scope === "all" || scope === kind;
}

export function registerFaults(app: FastifyInstance, db: BusinessDb, now: () => Date): void {
  async function hits(
    config: MockConfig,
    mode: WindowFaultMode,
    window: FaultWindow | null,
    kind: RequestKind,
  ) {
    if (window === null || !inScope(window.scope, kind)) {
      return false;
    }
    const arrival = businessTime(config, now);
    const openedAt = window.openedAt ?? (await openFaultWindow(db, mode, arrival));
    return arrival.getTime() < openedAt.getTime() + window.durationMs;
  }

  const responseDelays = new WeakMap<FastifyRequest, number>();

  app.addHook("onRequest", async (request, reply) => {
    const kind = requestKind(request);
    if (kind === undefined) {
      return;
    }
    const config = await readMockConfig(db);
    const { unavailability, responseDelay } = config;
    if (responseDelay !== null && (await hits(config, "responseDelay", responseDelay, kind))) {
      responseDelays.set(request, responseDelay.delayMs);
    }
    if (await hits(config, "unavailability", unavailability, kind)) {
      return reply.code(503).send({
        error: {
          code: "SERVICE_UNAVAILABLE",
          message: "The service is temporarily unavailable; retry later",
        },
      });
    }
  });

  app.addHook("onSend", async (request, _reply, payload) => {
    const delayMs = responseDelays.get(request);
    if (delayMs !== undefined) {
      await sleep(delayMs);
    }
    return payload;
  });
}

export async function takeConnectionDrop(
  tx: BusinessTx,
  endpoint: WriteEndpoint,
): Promise<boolean> {
  const taken = await tx
    .update(mockConfig)
    .set({
      dropConnectionAfterCommit: sql`array_remove(${mockConfig.dropConnectionAfterCommit}, ${endpoint})`,
    })
    .where(
      and(eq(mockConfig.id, 1), sql`${endpoint} = any(${mockConfig.dropConnectionAfterCommit})`),
    )
    .returning({ id: mockConfig.id });
  return taken.length > 0;
}
