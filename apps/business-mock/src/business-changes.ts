import { z } from "zod";

const id = z.string().min(1);

export const businessChangeSchema = z.discriminatedUnion("kind", [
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
  z.object({ kind: z.literal("order_refunded"), orderId: id }).strict(),
  z.object({ kind: z.literal("return_fee"), returnFeeCents: z.int().nonnegative() }).strict(),
]);

export type BusinessChange = z.output<typeof businessChangeSchema>;

export const businessChangesRequestSchema = z
  .object({ changes: z.array(businessChangeSchema).min(1) })
  .strict();
