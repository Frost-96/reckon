import { canonicalJson } from "@reckon/shared";
import { z } from "zod";
import {
  type ConfirmationField,
  normalizedParameters,
  type ToolContext,
  type ToolError,
  type WriteToolDeclaration,
} from "./business-package.ts";
import { recordConfirmationRequest } from "./confirmations.ts";
import type { ExecutionTx } from "./db/database.ts";
import type { MessagePayload } from "./tasks.ts";

export interface InteractionTool<Parameters extends z.ZodType = z.ZodType> {
  kind: "interaction";
  name: string;
  description: string;
  parameters: Parameters;
  ask(parameters: z.output<Parameters>, context: InteractionContext): Promise<Question>;
}

export interface InteractionContext extends ToolContext {
  requestTimeoutMs: number;
}

export interface Question {
  content: string;
  payload: MessagePayload;
  result: unknown;
  record?(tx: ExecutionTx, at: { taskId: string; seq: number }): Promise<void>;
}

function defineInteractionTool<Parameters extends z.ZodType>(
  tool: InteractionTool<Parameters>,
): InteractionTool {
  return tool;
}

export const askUser = defineInteractionTool({
  kind: "interaction",
  name: "ask_user",
  description: "向顾客追问缺失的信息，然后结束本轮、等待顾客回答。",
  parameters: z.object({
    question: z.string().min(1).describe("向顾客提出的问题"),
    slot: z.string().min(1).describe("这个问题要补全的信息，用业务工具的参数名表示"),
    options: z.array(z.string().min(1)).min(1).optional().describe("可供顾客选择的选项"),
  }),
  async ask({ question, slot, options }) {
    return {
      content: question,
      payload: { kind: "question", slot, ...(options === undefined ? {} : { options }) },
      result: { status: "waiting_for_customer" },
    };
  },
});

export const requestConfirmationName = "request_confirmation";

export function requestConfirmation(writeTools: readonly WriteToolDeclaration[]): InteractionTool {
  const byName = new Map(writeTools.map((tool) => [tool.name, tool]));
  const [first, ...rest] = writeTools.map((tool) =>
    z.object({
      tool: z.literal(tool.name).describe("要确认的写工具"),
      parameters: tool.parameters.describe("该写工具的完整参数，与随后调用它时一致"),
      message: z.string().min(1).describe("给顾客看的确认说明"),
    }),
  );
  if (first === undefined) {
    throw new Error("request_confirmation needs at least one write tool");
  }
  return defineInteractionTool({
    kind: "interaction",
    name: requestConfirmationName,
    description:
      "调用写工具之前，请顾客确认这组参数，然后结束本轮、等待顾客确认。参数一变，原确认即失效。",
    parameters: rest.length === 0 ? first : z.discriminatedUnion("tool", [first, ...rest]),
    async ask({ tool, parameters: parsed, message }, context) {
      const writeTool = byName.get(tool);
      if (writeTool === undefined) {
        throw new Error(`request_confirmation was parsed for ${tool}, which is not offered`);
      }
      const parameters = normalizedParameters(writeTool, parsed);
      const fields = await confirmationFields(writeTool, parameters, context);
      return {
        content: message,
        payload: { kind: "confirmation_request", tool, parameters, fields },
        result: { status: "waiting_for_customer" },
        record: (tx, at) => recordConfirmationRequest(tx, { ...at, tool, parameters }),
      };
    },
  });
}

async function confirmationFields(
  tool: WriteToolDeclaration,
  parameters: unknown,
  context: InteractionContext,
): Promise<ConfirmationField[]> {
  if (tool.confirmationFields === undefined) {
    return parameterFields(parameters);
  }
  const timeout = AbortSignal.timeout(context.requestTimeoutMs);
  try {
    return await tool.confirmationFields(parameters, {
      taskId: context.taskId,
      customerId: context.customerId,
      signal: AbortSignal.any([context.signal, timeout]),
    });
  } catch (error) {
    if (timeout.aborted && !context.signal.aborted) {
      return parameterFields(parameters);
    }
    throw error;
  }
}

function parameterFields(parameters: unknown): ConfirmationField[] {
  if (typeof parameters !== "object" || parameters === null) {
    return [{ label: "parameters", value: canonicalJson(parameters) }];
  }
  return Object.entries(parameters).map(([label, value]) => ({
    label,
    value: typeof value === "string" ? value : canonicalJson(value),
  }));
}

export const notExecuted: ToolError = {
  code: "NOT_EXECUTED",
  message: "未执行：本轮已转为等待用户",
};

export const withheldFromCustomer: ToolError = {
  code: "WITHHELD_FROM_CUSTOMER",
  message: "未发给顾客：业务条件在故障期间已变化，见随后的复查说明",
};
