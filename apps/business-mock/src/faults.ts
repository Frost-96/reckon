import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { type FaultMode, type FaultWindow, openFaultWindow, readMockConfig } from "./config.ts";
import type { BusinessDb } from "./db/database.ts";
import { faultScopes } from "./db/schema.ts";

// Fault modes the admin interface sets, each its own field of the mock config.
const faultWindowFields = {
  scope: z.enum(faultScopes),
  // Business time, so a logical clock stretches or compresses it like the rest of business time.
  durationMs: z.int().positive(),
};

export const unavailabilitySchema = z.object(faultWindowFields).strict();

export const responseDelaySchema = z
  .object({ ...faultWindowFields, delayMs: z.int().positive() })
  .strict();

type FaultScope = (typeof faultScopes)[number];
type RequestKind = "reads" | "writes";

// Only business routes are disturbed; health and the admin interface always answer.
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

// Registers the fault modes ahead of every route, so a refusal comes before any processing.
export function registerFaults(app: FastifyInstance, db: BusinessDb, now: () => Date): void {
  // Whether the window of `mode` covers a request of `kind` arriving now; opens it if due.
  async function hits(mode: FaultMode, window: FaultWindow | null, kind: RequestKind) {
    if (window === null || !inScope(window.scope, kind)) {
      return false;
    }
    const arrival = now();
    const openedAt = window.openedAt ?? (await openFaultWindow(db, mode, arrival));
    return arrival.getTime() < openedAt.getTime() + window.durationMs;
  }

  const responseDelays = new WeakMap<FastifyRequest, number>();

  app.addHook("onRequest", async (request, reply) => {
    const kind = requestKind(request);
    if (kind === undefined) {
      return;
    }
    const { unavailability, responseDelay } = await readMockConfig(db);
    if (responseDelay !== null && (await hits("responseDelay", responseDelay, kind))) {
      responseDelays.set(request, responseDelay.delayMs);
    }
    if (await hits("unavailability", unavailability, kind)) {
      // Turned away before processing: nothing was committed and no idempotency key was taken.
      return reply.code(503).send({
        error: {
          code: "SERVICE_UNAVAILABLE",
          message: "The service is temporarily unavailable; retry later",
        },
      });
    }
  });

  // The request has been processed (a write committed) by the time its response is held back.
  app.addHook("onSend", async (request, _reply, payload) => {
    const delayMs = responseDelays.get(request);
    if (delayMs !== undefined) {
      await sleep(delayMs);
    }
    return payload;
  });
}
