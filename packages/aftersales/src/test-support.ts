import type { AddressInfo } from "node:net";
import { type BusinessMockUnderTest, startBusinessMock } from "@reckon/business-mock/test-support";
import {
  createExecutor,
  createScriptedModel,
  createTask,
  type ExecutionDb,
  type ExecutorOptions,
  listUserVisibleMessages,
  postCustomerMessage,
  type ScriptedModel,
  type ScriptedStep,
} from "@reckon/kernel";
import {
  type RunSettingsInput,
  startExecutionTestDatabase,
  taskInRun,
} from "@reckon/kernel/testing";

export { lastToolResult } from "@reckon/kernel/testing";

import { createAftersalesPackage } from "./index.ts";

export interface AftersalesUnderTest {
  mock: BusinessMockUnderTest;
  businessServiceUrl: string;
  db: ExecutionDb;
  newTask(customerId: string): Promise<string>;
  runTurn(script: ScriptedStep[]): Promise<ScriptedModel>;
  confirmedReturn(customerId: string, parameters: unknown): Promise<string>;
  close(): Promise<void>;
}

export interface AftersalesTestOptions {
  now?: () => Date;
  executor?: Partial<Omit<ExecutorOptions, "db" | "businessPackage" | "model">>;
  run?: RunSettingsInput;
}

export async function startAftersalesUnderTest(
  options: AftersalesTestOptions = {},
): Promise<AftersalesUnderTest> {
  const mock = await startBusinessMock(options.now === undefined ? {} : { now: options.now });
  await mock.app.listen({ host: "127.0.0.1", port: 0 });
  const businessServiceUrl = `http://127.0.0.1:${(mock.app.server.address() as AddressInfo).port}`;
  const database = await startExecutionTestDatabase();
  const { db } = database;

  async function newTask(customerId: string): Promise<string> {
    return options.run === undefined
      ? (await createTask(db, { customerId })).id
      : taskInRun(db, options.run, customerId);
  }

  async function runTurn(script: ScriptedStep[]): Promise<ScriptedModel> {
    const model = createScriptedModel(script);
    const executor = createExecutor({
      db,
      owner: "executor-1",
      businessPackage: createAftersalesPackage({ businessServiceUrl }),
      model,
      ...options.executor,
    });
    await executor.runOnce();
    return model;
  }

  return {
    mock,
    businessServiceUrl,
    db,
    newTask,
    runTurn,
    async confirmedReturn(customerId, parameters) {
      const taskId = await newTask(customerId);
      await postCustomerMessage(db, taskId, "我要退货");
      await runTurn([
        {
          toolCalls: [
            {
              name: "request_confirmation",
              arguments: { tool: "submit_return", parameters, message: "请确认退货信息" },
            },
          ],
        },
      ]);
      await confirmLatestRequest(db, taskId);
      return taskId;
    },
    async close() {
      await database.close();
      await mock.close();
    },
  };
}

export async function confirmLatestRequest(db: ExecutionDb, taskId: string): Promise<void> {
  const request = (await listUserVisibleMessages(db, taskId)).at(-1);
  if (request?.payload?.kind !== "confirmation_request") {
    throw new Error("The agent did not ask for confirmation");
  }
  await postCustomerMessage(db, taskId, "确认", { confirms: request.seq });
}
