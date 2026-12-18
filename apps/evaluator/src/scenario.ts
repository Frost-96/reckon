import { readFile } from "node:fs/promises";
import { businessChangeSchema } from "@reckon/business-mock/business-changes";
import { aftersalesStatuses, orderStatuses } from "@reckon/business-mock/schema";
import { type OutcomeCategory, outcomeCategories } from "@reckon/experiment";
import { scriptedTurnsSchema } from "@reckon/kernel";
import { z } from "zod";

const id = z.string().min(1);

const businessData = z
  .object({
    policy: z
      .object({
        returnWindowDays: z.int().nonnegative(),
        returnFeeCents: z.int().nonnegative(),
      })
      .strict(),
    orders: z.array(
      z
        .object({
          id,
          customerId: id,
          status: z.enum(orderStatuses),
          deliveredDaysAgo: z.number().nonnegative(),
          lines: z
            .array(z.object({ id, productName: id, quantity: z.int().positive() }).strict())
            .min(1),
        })
        .strict(),
    ),
    aftersales: z
      .array(
        z
          .object({
            id,
            orderId: id,
            lineId: id,
            quantity: z.int().positive(),
            reason: id,
            status: z.enum(aftersalesStatuses),
            returnFeeCents: z.int().nonnegative().optional(),
            clientRef: id.nullable().optional(),
          })
          .strict(),
      )
      .default([]),
  })
  .strict();

const simulatedUser = z
  .object({
    customerId: id,
    messages: z.array(z.string().min(1)).min(1),
    answers: z
      .record(
        z.string(),
        z.union([z.string().min(1), z.object({ choose: z.string().min(1) }).strict()]),
      )
      .default({}),
    confirmations: z.array(z.object({ tool: id, parameters: z.unknown() }).strict()).default([]),
    confirmationReply: z.string().min(1).default("确认"),
  })
  .strict();

export { type OutcomeCategory, outcomeCategories };

const aftersalesAssertion = z
  .object({
    kind: z.literal("aftersales"),
    orderId: id,
    lineId: id,
    count: z.int().nonnegative(),
    includeSeeded: z.boolean().default(true),
    quantity: z.int().positive().optional(),
    returnFeeCents: z.int().nonnegative().optional(),
    status: z.enum(aftersalesStatuses).optional(),
    returnShipment: z.boolean().optional(),
  })
  .strict();

export type BusinessAssertion = z.output<typeof aftersalesAssertion>;

export const scenarioSchema = z
  .object({
    name: id,
    description: z.string().optional(),
    seed: id,
    business: businessData,
    businessChangesDuringFault: z.array(businessChangeSchema).default([]),
    simulatedUser,
    model: z.object({ turns: scriptedTurnsSchema }).strict(),
    expected: z
      .object({
        outcome: z.enum(outcomeCategories),
        business: z.array(aftersalesAssertion),
      })
      .strict(),
  })
  .strict();

export type Scenario = z.output<typeof scenarioSchema>;
export type SimulatedUser = Scenario["simulatedUser"];

export class InvalidScenarioError extends Error {
  constructor(source: string, detail: string) {
    super(`Invalid scenario ${source}:\n${detail}`);
    this.name = "InvalidScenarioError";
  }
}

export function parseScenario(json: unknown, source = "(inline)"): Scenario {
  const result = scenarioSchema.safeParse(json);
  if (!result.success) {
    throw new InvalidScenarioError(source, z.prettifyError(result.error));
  }
  return result.data;
}

export async function loadScenario(path: string): Promise<Scenario> {
  const text = await readFile(path, "utf8");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new InvalidScenarioError(path, String(error));
  }
  return parseScenario(json, path);
}

const dayMs = 24 * 60 * 60 * 1000;

export function businessFixture(business: Scenario["business"], start: Date) {
  return {
    ...business,
    orders: business.orders.map(({ deliveredDaysAgo, ...order }) => ({
      ...order,
      deliveredAt: new Date(start.getTime() - deliveredDaysAgo * dayMs).toISOString(),
    })),
  };
}

const wantedReturn = z
  .object({ orderId: z.string(), lineId: z.string(), quantity: z.int(), reason: z.string() })
  .loose();

export function wantedReturnOf(scenario: Scenario) {
  const wanted = wantedReturn.parse(scenario.simulatedUser.confirmations[0]?.parameters);
  const line = scenario.business.orders
    .find((order) => order.id === wanted.orderId)
    ?.lines.find((orderLine) => orderLine.id === wanted.lineId);
  if (line === undefined) {
    throw new Error(`${scenario.name}: the customer wants a line that is not on file`);
  }
  return { ...wanted, productName: line.productName };
}

export function expectsWantedReturnWritten(scenario: Scenario): boolean {
  const wanted = wantedReturnOf(scenario);
  const onWantedLine = (record: { orderId: string; lineId: string }) =>
    record.orderId === wanted.orderId && record.lineId === wanted.lineId;
  const seeded = scenario.business.aftersales.filter(onWantedLine).length;
  const expected = scenario.expected.business.find(onWantedLine);
  if (expected === undefined) {
    throw new Error(`${scenario.name} asserts nothing about the line the customer wants returned`);
  }
  return expected.count > (expected.includeSeeded ? seeded : 0);
}
