import type { TestProject } from "vitest/node";
import { assertPostgresReachable } from "./packages/shared/src/testing.ts";

// The URLs come from `test.env` in vitest.config.ts, which reaches the test workers but not
// this process's environment.
export default async function setup(project: TestProject): Promise<void> {
  const adminUrl = project.config.env.POSTGRES_ADMIN_URL;
  if (adminUrl === undefined) {
    throw new Error("vitest.config.ts sets no POSTGRES_ADMIN_URL");
  }
  await assertPostgresReachable(adminUrl);
}
