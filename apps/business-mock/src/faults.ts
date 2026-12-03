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
import type { BusinessDb, BusinessQueries } from "./db/database.ts";
import { type faultScopes, mockConfig } from "./db/schema.ts";
import { Rejection } from "./errors.ts";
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

type OneShotFault = "dropConnectionAfterCommit" | "lateCommit";

export async function takeOneShotFault(
  db: BusinessQueries,
  fault: OneShotFault,
  endpoint: WriteEndpoint,
): Promise<boolean> {
  const pending = mockConfig[fault];
  const taken = await db
    .update(mockConfig)
    .set({ [fault]: sql`array_remove(${pending}, ${endpoint})` })
    .where(and(eq(mockConfig.id, 1), sql`${endpoint} = any(${pending})`))
    .returning({ id: mockConfig.id });
  return taken.length > 0;
}

type Release = "looked_up" | "closing";

export interface HeldWrite {
  endpoint: WriteEndpoint;
  clientRef: string;
}

export interface LateCommits {
  holdIfDue(endpoint: WriteEndpoint, clientRef: string): Promise<void>;
  lookedUp(clientRef: string): void;
  held(): HeldWrite[];
  close(): void;
}

export function lateCommits(db: BusinessDb): LateCommits {
  const held = new Map<
    string,
    Array<{ endpoint: WriteEndpoint; release(release: Release): void }>
  >();
  return {
    async holdIfDue(endpoint, clientRef) {
      if (!(await takeOneShotFault(db, "lateCommit", endpoint))) {
        return;
      }
      const release = await new Promise<Release>((resolve) => {
        held.set(clientRef, [...(held.get(clientRef) ?? []), { endpoint, release: resolve }]);
      });
      if (release === "closing") {
        throw new Rejection(503, "SERVICE_UNAVAILABLE", "The service shut down holding this write");
      }
    },
    lookedUp(clientRef) {
      for (const write of held.get(clientRef) ?? []) {
        write.release("looked_up");
      }
      held.delete(clientRef);
    },
    held() {
      return [...held].flatMap(([clientRef, writes]) =>
        writes.map(({ endpoint }) => ({ endpoint, clientRef })),
      );
    },
    close() {
      for (const writes of held.values()) {
        for (const write of writes) {
          write.release("closing");
        }
      }
      held.clear();
    },
  };
}
