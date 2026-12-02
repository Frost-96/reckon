import { z } from "zod";

// Changes to the business data that someone other than the task makes while the task's executor
// is down (故障期间业务状态变化), applied through the admin interface. The evaluator imports these,
// so a scenario names its changes in the mock's own terms.

const id = z.string().min(1);

export const businessChangeSchema = z.discriminatedUnion("kind", [
  // Another party opens an aftersales application on the line, in progress and without a
  // client ref: not one of the task's writes (ADR 0005).
  z
    .object({
      kind: z.literal("other_application"),
      id,
      orderId: id,
      lineId: id,
      quantity: z.int().positive(),
      reason: id.default("他人提交的售后申请"),
    })
    .strict(),
  // The order is refunded: nothing on it can be returned any more.
  z.object({ kind: z.literal("order_refunded"), orderId: id }).strict(),
  // The shop's return fee changes (ADR 0006).
  z.object({ kind: z.literal("return_fee"), returnFeeCents: z.int().nonnegative() }).strict(),
]);

export type BusinessChange = z.output<typeof businessChangeSchema>;

// POST /admin/business-changes: made in one transaction, all or none.
export const businessChangesRequestSchema = z
  .object({ changes: z.array(businessChangeSchema).min(1) })
  .strict();
