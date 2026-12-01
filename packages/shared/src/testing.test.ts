import { createServer } from "node:net";
import { expect, test } from "vitest";
import { requireEnv } from "./env.ts";
import { assertPostgresReachable } from "./testing.ts";

// A port nothing listens on: the OS hands it out, then it is closed again.
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === "string") {
    throw new Error("Expected a TCP address");
  }
  return address.port;
}

test("an unreachable PostgreSQL is reported with how to start it, without the password", async () => {
  const port = await closedPort();
  const check = assertPostgresReachable(`postgres://postgres:s3cret@127.0.0.1:${port}/postgres`);

  await expect(check).rejects.toThrow(`127.0.0.1:${port}`);
  await expect(check).rejects.toThrow("pnpm db:up");
  await expect(check).rejects.not.toThrow("s3cret");
});

test("a reachable PostgreSQL passes the check", async () => {
  await expect(assertPostgresReachable(requireEnv("POSTGRES_ADMIN_URL"))).resolves.toBeUndefined();
});
