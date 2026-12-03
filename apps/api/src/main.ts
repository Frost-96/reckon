import { migrateExecutionDatabase } from "@reckon/kernel";
import { requireEnv } from "@reckon/shared";
import pg from "pg";
import { buildApp } from "./app.ts";

const pool = new pg.Pool({ connectionString: requireEnv("EXECUTION_DATABASE_URL") });
await migrateExecutionDatabase(pool);
const businessMockUrl = process.env.DEMO_BUSINESS_MOCK_URL;
const app = buildApp(
  pool,
  businessMockUrl === undefined ? {} : { demoControls: { businessMockUrl } },
);

await app.listen({ host: "0.0.0.0", port: Number(requireEnv("PORT")) });

async function shutdown(): Promise<void> {
  await app.close();
  await pool.end();
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
