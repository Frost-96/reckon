import type { z } from "zod";
import type { dispositionKinds } from "./db/schema.ts";
import type { WriteIntentState } from "./write-intents.ts";

export type Volatility = "stable" | "volatile";

export interface ToolContext {
  taskId: string;
  customerId: string;
  signal: AbortSignal;
}

export interface ToolError {
  code: string;
  message: string;
  operation?: string;
}

export type ToolOutcome = { ok: true; value: unknown } | { ok: false; error: ToolError };

export interface ServiceUnavailable {
  status: "unavailable";
  error: ToolError;
}

export interface ReadToolDeclaration<Parameters extends z.ZodType = z.ZodType> {
  kind: "read";
  name: string;
  description: string;
  parameters: Parameters;
  volatility: Volatility;
  run(
    parameters: z.output<Parameters>,
    context: ToolContext,
  ): Promise<ToolOutcome | ServiceUnavailable>;
}

export interface WriteRequest<Parameters = unknown> {
  parameters: Parameters;
  operationId: string;
  deadline: Date;
  signal: AbortSignal;
}

export type WriteOutcome =
  | { status: "done"; result: unknown }
  | { status: "rejected"; error: ToolError }
  | { status: "parameter_mismatch"; error: ToolError }
  | { status: "deadline_exceeded"; error: ToolError }
  | { status: "unknown" }
  | ServiceUnavailable;

export interface VerificationRequest<Parameters = unknown> {
  parameters: Parameters;
  operationId: string;
  signal: AbortSignal;
}

export type VerificationOutcome =
  | { status: "done"; result: unknown }
  | { status: "absent" }
  | { status: "inconclusive" }
  | ServiceUnavailable;

export interface WriteOperationContext {
  customerId: string;
  earlier: readonly unknown[];
}

export interface WriteOperationDeclaration<ToolParameters = unknown, Parameters = unknown> {
  name: string;
  parameters(tool: ToolParameters, context: WriteOperationContext): Parameters;
  send(request: WriteRequest<Parameters>): Promise<WriteOutcome>;
  verify(request: VerificationRequest<Parameters>): Promise<VerificationOutcome>;
}

export interface ConfirmationField {
  label: string;
  value: string;
}

export interface WriteToolDeclaration<Parameters extends z.ZodType = z.ZodType> {
  kind: "write";
  name: string;
  description: string;
  parameters: Parameters;
  normalize?(parameters: z.output<Parameters>): z.output<Parameters>;
  requiresConfirmation?: boolean;
  confirmationFields?(
    parameters: z.output<Parameters>,
    context: ToolContext,
  ): Promise<ConfirmationField[]>;
  identity(parameters: z.output<Parameters>): unknown;
  operations: readonly WriteOperationDeclaration<z.output<Parameters>>[];
}

export type ToolDeclaration = ReadToolDeclaration | WriteToolDeclaration;

export function normalizedParameters(tool: WriteToolDeclaration, parsed: unknown): unknown {
  return tool.normalize === undefined ? parsed : tool.normalize(parsed);
}

export function requiresConfirmation(tool: WriteToolDeclaration): boolean {
  return tool.requiresConfirmation ?? true;
}

export interface WriteIntentView {
  tool: string;
  operation: string;
  operationId: string;
  state: WriteIntentState;
  parameters: unknown;
  result: unknown;
  error: ToolError | null;
  verification: "done" | "absent" | "inconclusive" | null;
  tookEffect: boolean | null;
}

export interface HandoffSituation {
  reason: string;
  detail?: ToolError;
  writeIntents: readonly WriteIntentView[];
}

export interface ReadChange {
  tool: string;
  parameters: unknown;
  before: unknown;
  after: unknown;
}

export interface ConfirmationSubject {
  tool: string;
  parameters: unknown;
}

export interface AssessInput {
  customerId: string;
  changes: readonly ReadChange[];
  writeIntents: readonly WriteIntentView[];
  confirmation: ConfirmationSubject | undefined;
  unansweredConfirmation: ConfirmationSubject | undefined;
  unexecutedConfirmation: ConfirmationSubject | undefined;
}

export type Disposition =
  | { kind: "continue" }
  | { kind: Exclude<DispositionKind, "continue">; reason: ToolError };

export type DispositionKind = (typeof dispositionKinds)[number];

export interface BusinessPackage {
  systemPrompt: string;
  tools: readonly ToolDeclaration[];
  suggestNextStep?(situation: HandoffSituation): string;
  assess?(input: AssessInput): Disposition;
}

export function defineReadTool<Parameters extends z.ZodType>(
  declaration: ReadToolDeclaration<Parameters>,
): ToolDeclaration {
  return declaration;
}

export function defineWriteTool<Parameters extends z.ZodType>(
  declaration: WriteToolDeclaration<Parameters>,
): ToolDeclaration {
  return declaration;
}

export function defineWriteOperation<ToolParameters, Parameters>(
  declaration: WriteOperationDeclaration<ToolParameters, Parameters>,
): WriteOperationDeclaration<ToolParameters> {
  return declaration;
}
