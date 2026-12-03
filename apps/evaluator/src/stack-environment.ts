import { connectExecutionDb } from "@reckon/kernel";
import pg from "pg";
import { connectBusinessReader } from "./business-assertions.ts";
import type { ScenarioEnvironment } from "./run-scenario.ts";

export interface StackConnection {
  environment: ScenarioEnvironment;
  close(): Promise<void>;
}

export function connectToStack(env: NodeJS.ProcessEnv = process.env): StackConnection {
  const postgres = `localhost:${env.POSTGRES_PORT ?? "5432"}`;
  const password = (name: string, fallback: string) => encodeURIComponent(env[name] ?? fallback);
  const executionDatabaseUrl =
    env.EXECUTION_DATABASE_URL ??
    `postgres://execution:${password("EXECUTION_DB_PASSWORD", "execution")}@${postgres}/execution`;
  const businessReaderDatabaseUrl =
    env.BUSINESS_READER_DATABASE_URL ??
    `postgres://business_reader:${password("BUSINESS_READER_DB_PASSWORD", "business_reader")}@${postgres}/business`;
  const executionPool = new pg.Pool({ connectionString: executionDatabaseUrl });
  const business = connectBusinessReader(businessReaderDatabaseUrl);
  return {
    environment: {
      taskApiUrl: env.TASK_API_URL ?? `http://localhost:${env.API_PORT ?? "3000"}`,
      businessMockUrl:
        env.BUSINESS_MOCK_URL ?? `http://localhost:${env.BUSINESS_MOCK_PORT ?? "3100"}`,
      executionDb: connectExecutionDb(executionPool),
      business,
    },
    async close() {
      await executionPool.end();
      await business.close();
    },
  };
}
