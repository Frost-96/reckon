import { and, eq, sql } from "drizzle-orm";
import type { WriteEndpoint } from "./config.ts";
import type { BusinessTx } from "./db/database.ts";
import { mockConfig } from "./db/schema.ts";

// Inside the committing transaction: whether this write's connection is to be dropped instead
// of answered. Taking the endpoint off the list in the same transaction makes the drop happen
// once, and only after a write that really committed.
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
