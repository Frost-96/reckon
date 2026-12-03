import { z } from "zod";
import {
  type BusinessPackage,
  requiresConfirmation,
  type ToolDeclaration,
  type Volatility,
  type WriteToolDeclaration,
} from "./business-package.ts";
import { askUser, type InteractionTool, requestConfirmation } from "./interaction.ts";
import type { ModelToolDefinition } from "./model.ts";

export type RegisteredTool = ToolDeclaration | InteractionTool;

export interface ToolRegistry {
  definitions: ModelToolDefinition[];
  find(name: string): RegisteredTool | undefined;
}

const volatilities: readonly Volatility[] = ["stable", "volatile"];
const reservedNames: readonly string[] = ["ask_user", "request_confirmation"];

export function createToolRegistry(businessPackage: BusinessPackage): ToolRegistry {
  const confirmed = businessPackage.tools.filter(
    (tool): tool is WriteToolDeclaration => tool.kind === "write" && requiresConfirmation(tool),
  );
  const builtIns: InteractionTool[] =
    confirmed.length === 0 ? [askUser] : [askUser, requestConfirmation(confirmed)];
  const byName = new Map<string, RegisteredTool>();
  for (const tool of businessPackage.tools) {
    if (byName.has(tool.name)) {
      throw new Error(`Tool ${tool.name} is declared more than once`);
    }
    if (reservedNames.includes(tool.name)) {
      throw new Error(`Tool name ${tool.name} is reserved for the kernel`);
    }
    if (tool.kind === "read" && !volatilities.includes(tool.volatility)) {
      throw new Error(`Read tool ${tool.name} must declare its volatility as stable or volatile`);
    }
    byName.set(tool.name, tool);
  }
  for (const builtIn of builtIns) {
    byName.set(builtIn.name, builtIn);
  }
  const definitions = [...byName.values()].map(
    (tool): ModelToolDefinition => ({
      name: tool.name,
      description: tool.description,
      parameters: parameterSchema(tool),
    }),
  );
  return { definitions, find: (name) => byName.get(name) };
}

export function modelToolDefinitions(businessPackage: BusinessPackage): ModelToolDefinition[] {
  return createToolRegistry(businessPackage).definitions;
}

function parameterSchema(tool: RegisteredTool): Record<string, unknown> {
  const { $schema: _, ...schema } = z.toJSONSchema(tool.parameters, { io: "input" });
  return schema;
}
