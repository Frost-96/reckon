import type { AddressInfo } from "node:net";
import { type BusinessMockUnderTest, startBusinessMock } from "@reckon/business-mock/test-support";
import {
  createTask,
  type ExecutionDb,
  listUserVisibleMessages,
  postCustomerMessage,
  type ScriptedModel,
  type ScriptedStep,
  type TurnOutcome,
} from "@reckon/kernel";
import {
  crashTurnWith,
  type RunSettingsInput,
  runTurnWith,
  startExecutionTestDatabase,
  type TurnCrash,
  type TurnOptions,
  taskInRun,
} from "@reckon/kernel/testing";

export { lastToolResult } from "@reckon/kernel/testing";

import { createAftersalesPackage } from "./index.ts";

export interface AftersalesUnderTest {
  mock: BusinessMockUnderTest;
  businessServiceUrl: string;
  db: ExecutionDb;
  newTask(customerId: string): Promise<string>;
  runTurn(
    script: ScriptedStep[],
    options?: TurnOptions,
  ): Promise<{ model: ScriptedModel; outcome: TurnOutcome | undefined }>;
  crashTurn(script: ScriptedStep[], crash: TurnCrash): Promise<void>;
  confirmedReturn(customerId: string, parameters: unknown): Promise<string>;
  close(): Promise<void>;
}

export interface AftersalesTestOptions {
  now?: () => Date;
  executor?: TurnOptions;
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

  function runTurn(script: ScriptedStep[], turnOptions: TurnOptions = {}) {
    const businessPackage = createAftersalesPackage({ businessServiceUrl });
    return runTurnWith(db, businessPackage, script, { ...options.executor, ...turnOptions });
  }

  return {
    mock,
    businessServiceUrl,
    db,
    newTask,
    runTurn,
    async crashTurn(script, crash) {
      const businessPackage = createAftersalesPackage({ businessServiceUrl });
      await crashTurnWith(db, businessPackage, script, { ...options.executor, ...crash });
    },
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
