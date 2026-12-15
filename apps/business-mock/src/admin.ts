import { and, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { findAftersales } from "./aftersales.ts";
import { type BusinessChange, businessChangesRequestSchema } from "./business-changes.ts";
import {
  defaultMockConfig,
  type FaultWindow,
  type MockConfig,
  readMockConfig,
  writeMockConfig,
} from "./config.ts";
import type { BusinessDb, BusinessTx } from "./db/database.ts";
import {
  aftersalesOrders,
  aftersalesPolicy,
  aftersalesStatuses,
  idempotencyKeys,
  mockConfig,
  orderLines,
  orderStatuses,
  orders,
  returnShipments,
} from "./db/schema.ts";
import { parseRequest, Rejection, timestamp } from "./errors.ts";
import type { LateCommits } from "./faults.ts";
import { readPolicy } from "./orders.ts";
import { configPatchSchema, type UnavailabilitySetting } from "./settings.ts";
import type { WriteRequestLog } from "./write-requests.ts";

const fixtureSchema = z.object({
  policy: z.object({
    returnWindowDays: z.int().nonnegative(),
    returnFeeCents: z.int().nonnegative(),
  }),
  orders: z.array(
    z.object({
      id: z.string().min(1),
      customerId: z.string().min(1),
      status: z.enum(orderStatuses),
      deliveredAt: timestamp,
      lines: z
        .array(
          z.object({
            id: z.string().min(1),
            productName: z.string().min(1),
            quantity: z.int().positive(),
          }),
        )
        .min(1),
    }),
  ),
  aftersales: z
    .array(
      z.object({
        id: z.string().min(1),
        orderId: z.string().min(1),
        lineId: z.string().min(1),
        quantity: z.int().positive(),
        reason: z.string().min(1),
        status: z.enum(aftersalesStatuses),
        returnFeeCents: z.int().nonnegative().default(0),
        clientRef: z.string().min(1).nullable().default(null),
      }),
    )
    .default([]),
});

const resetSchema = z.object({ seed: z.string().min(1), fixture: fixtureSchema });

function patchedWindow<Setting extends UnavailabilitySetting>(
  patch: Setting | null | undefined,
  current: FaultWindow<Setting> | null,
): FaultWindow<Setting> | null {
  return patch === undefined ? current : patch && { ...patch, openedAt: null };
}

export function registerAdminRoutes(
  app: FastifyInstance,
  db: BusinessDb,
  late: LateCommits,
  writeRequests: WriteRequestLog,
): void {
  app.get("/admin/held-writes", async () => late.held());

  app.get("/admin/write-requests", async () => writeRequests.list());

  app.get<{ Params: { customerId: string } }>(
    "/admin/customers/:customerId/aftersales",
    async (request) => findAftersales(db, { customerId: request.params.customerId }),
  );

  app.post("/admin/reset", async (request, reply) => {
    const { seed, fixture } = parseRequest(resetSchema, request.body);
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`truncate ${returnShipments}, ${aftersalesOrders}, ${orderLines}, ${orders}, ${aftersalesPolicy}, ${idempotencyKeys}, ${mockConfig}`,
      );
      await tx.insert(aftersalesPolicy).values({ id: 1, ...fixture.policy });
      if (fixture.orders.length > 0) {
        await tx.insert(orders).values(
          fixture.orders.map((order) => ({
            id: order.id,
            customerId: order.customerId,
            status: order.status,
            deliveredAt: new Date(order.deliveredAt),
          })),
        );
        await tx
          .insert(orderLines)
          .values(
            fixture.orders.flatMap((order) =>
              order.lines.map((line) => ({ orderId: order.id, ...line })),
            ),
          );
      }
      if (fixture.aftersales.length > 0) {
        await tx.insert(aftersalesOrders).values(fixture.aftersales);
      }
      await writeMockConfig(tx, { ...defaultMockConfig, scenarioSeed: seed });
    });
    writeRequests.clear();
    return reply.code(204).send();
  });

  app.post("/admin/business-changes", async (request, reply) => {
    const { changes } = parseRequest(businessChangesRequestSchema, request.body);
    await db.transaction(async (tx) => {
      for (const change of changes) {
        await makeBusinessChange(tx, change);
      }
    });
    return reply.code(204).send();
  });

  app.get("/admin/config", async () => readMockConfig(db));

  app.patch("/admin/config", async (request) => {
    const patch = parseRequest(configPatchSchema, request.body);
    return db.transaction(async (tx) => {
      const current = await readMockConfig(tx);
      const config: MockConfig = {
        scenarioSeed: current.scenarioSeed,
        idempotencyMode: patch.idempotencyMode ?? current.idempotencyMode,
        checkFee: patch.checkFee ?? current.checkFee,
        processingDelayMs: patch.processingDelayMs ?? current.processingDelayMs,
        clock: patch.clock === undefined ? current.clock : patch.clock,
        dropConnectionAfterCommit: [
          ...new Set(patch.dropConnectionAfterCommit ?? current.dropConnectionAfterCommit),
        ],
        lateCommit: [...new Set(patch.lateCommit ?? current.lateCommit)],
        unavailability: patchedWindow(patch.unavailability, current.unavailability),
        responseDelay: patchedWindow(patch.responseDelay, current.responseDelay),
      };
      await writeMockConfig(tx, config);
      return config;
    });
  });
}

function changeRefused(message: string): Rejection {
  return new Rejection(409, "BUSINESS_CHANGE_REFUSED", message);
}

async function makeBusinessChange(tx: BusinessTx, change: BusinessChange): Promise<void> {
  switch (change.kind) {
    case "other_application": {
      const { kind: _, ...application } = change;
      const [line] = await tx
        .select({ id: orderLines.id })
        .from(orderLines)
        .where(and(eq(orderLines.orderId, change.orderId), eq(orderLines.id, change.lineId)));
      if (line === undefined) {
        throw changeRefused(`Order ${change.orderId} has no line ${change.lineId}`);
      }
      const [active] = await tx
        .select({ id: aftersalesOrders.id })
        .from(aftersalesOrders)
        .where(
          and(
            eq(aftersalesOrders.orderId, change.orderId),
            eq(aftersalesOrders.lineId, change.lineId),
            eq(aftersalesOrders.status, "in_progress"),
          ),
        );
      if (active !== undefined) {
        throw changeRefused(`Aftersales order ${active.id} for this line is already in progress`);
      }
      const { returnFeeCents } = await readPolicy(tx);
      await tx
        .insert(aftersalesOrders)
        .values({ ...application, status: "in_progress", returnFeeCents, clientRef: null });
      return;
    }
    case "order_refunded": {
      const refunded = await tx
        .update(orders)
        .set({ status: "refunded" })
        .where(eq(orders.id, change.orderId))
        .returning({ id: orders.id });
      if (refunded.length === 0) {
        throw changeRefused(`No order ${change.orderId}`);
      }
      return;
    }
    case "return_fee":
      await tx.update(aftersalesPolicy).set({ returnFeeCents: change.returnFeeCents });
  }
}
