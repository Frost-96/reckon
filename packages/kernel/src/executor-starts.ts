import type { ExecutionQueries } from "./db/database.ts";
import { executorStarts } from "./db/schema.ts";

export async function recordExecutorStart(
  db: ExecutionQueries,
  start: { owner: string; host: string },
): Promise<void> {
  await db.insert(executorStarts).values(start);
}
