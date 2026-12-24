import { z } from "zod";
import {
  type ConfirmationSubject,
  normalizedParameters,
  type ToolError,
} from "./business-package.ts";
import { requestConfirmationName } from "./interaction.ts";
import type { ModelToolCall } from "./model.ts";
import type { NewStep } from "./step-log.ts";
import type { RegisteredTool, ToolRegistry } from "./tool-registry.ts";

export interface PendingToolCalls {
  decidedAtSeq: number;
  calls: ModelToolCall[];
}

export function pendingToolCalls(steps: readonly NewStep[], turn: number): PendingToolCalls {
  const turnSteps = steps.filter((step) => step.turn === turn);
  const modelIndex = turnSteps.findLastIndex((step) => step.kind === "model");
  const modelStep = turnSteps[modelIndex];
  if (modelStep?.kind !== "model") {
    return { decidedAtSeq: 0, calls: [] };
  }
  return {
    decidedAtSeq: modelStep.seq,
    calls: modelStep.output.toolCalls.slice(turnSteps.length - 1 - modelIndex),
  };
}

export type ParsedToolCall =
  | { ok: true; tool: RegisteredTool; parameters: unknown }
  | { ok: false; error: ToolError };

export function parseToolCall(tools: ToolRegistry, call: ModelToolCall): ParsedToolCall {
  const tool = tools.find(call.name);
  if (tool === undefined) {
    return { ok: false, error: { code: "UNKNOWN_TOOL", message: `No tool named ${call.name}` } };
  }
  let json: unknown;
  try {
    json = JSON.parse(call.arguments);
  } catch {
    return { ok: false, error: { code: "INVALID_ARGUMENTS", message: "Arguments are not JSON" } };
  }
  const result = tool.parameters.safeParse(json);
  if (!result.success) {
    return {
      ok: false,
      error: { code: "INVALID_ARGUMENTS", message: z.prettifyError(result.error) },
    };
  }
  const parameters = tool.kind === "write" ? normalizedParameters(tool, result.data) : result.data;
  return { ok: true, tool, parameters };
}

const confirmationRequest = z.object({ tool: z.string(), parameters: z.unknown() });

export function unexecutedConfirmation(
  tools: ToolRegistry,
  steps: readonly NewStep[],
  turn: number,
): ConfirmationSubject | undefined {
  for (const call of pendingToolCalls(steps, turn).calls) {
    const parsed = parseToolCall(tools, call);
    if (!parsed.ok || parsed.tool.name !== requestConfirmationName) {
      continue;
    }
    const { tool, parameters } = confirmationRequest.parse(parsed.parameters);
    const writeTool = tools.find(tool);
    if (writeTool?.kind === "write") {
      return { tool, parameters: normalizedParameters(writeTool, parameters) };
    }
  }
  return undefined;
}
