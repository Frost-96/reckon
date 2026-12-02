import type { z } from "zod";
import type { dispositionKinds } from "./db/schema.ts";
import type { WriteIntentState } from "./write-intents.ts";

// What a business package plugs into the kernel. The kernel knows nothing about the business
// beyond these declarations.

export type Volatility = "stable" | "volatile";

export interface ToolContext {
  taskId: string;
  customerId: string;
  signal: AbortSignal;
}

export interface ToolError {
  code: string;
  message: string;
  // For a write tool: the write operation the error is about.
  operation?: string;
}

// An error outcome is passed to the model as a structured error, not thrown.
export type ToolOutcome = { ok: true; value: unknown } | { ok: false; error: ToolError };

// The business service turned the request away before handling it (e.g. HTTP 503), so nothing
// happened: the kernel retries it under the run's retry policy.
export interface ServiceUnavailable {
  status: "unavailable";
  error: ToolError;
}

export interface ReadToolDeclaration<Parameters extends z.ZodType = z.ZodType> {
  kind: "read";
  name: string;
  description: string;
  parameters: Parameters;
  // Of the most volatile part of the result; a tool is not split to separate volatilities.
  volatility: Volatility;
  // The kernel aborts `context.signal` when the attempt runs past the retry policy's timeout,
  // and then retries; so does it after ServiceUnavailable.
  run(
    parameters: z.output<Parameters>,
    context: ToolContext,
  ): Promise<ToolOutcome | ServiceUnavailable>;
}

export interface WriteRequest<Parameters = unknown> {
  // This operation's own parameters, exactly as its write intent records them.
  parameters: Parameters;
  operationId: string;
  // Business (logical) time after which the business service must not commit the write.
  deadline: Date;
  signal: AbortSignal;
}

export type WriteOutcome =
  // Committed, by this request or by an earlier one with the same operation ID.
  | { status: "done"; result: unknown }
  // A business rule refused it; nothing was committed.
  | { status: "rejected"; error: ToolError }
  // Refused: the operation ID already stands for a write with other parameters. What took
  // effect is not what this request asks for, so no automatic step can settle it.
  | { status: "parameter_mismatch"; error: ToolError }
  // No answer came, e.g. the connection dropped: the write may or may not have taken effect.
  | { status: "unknown" }
  | ServiceUnavailable;

export interface VerificationRequest<Parameters = unknown> {
  // The operation's parameters as its write intent records them.
  parameters: Parameters;
  operationId: string;
  signal: AbortSignal;
}

export type VerificationOutcome =
  // It took effect. The result is what the write returned, or would have returned.
  | { status: "done"; result: unknown }
  // It did not, and as its deadline has passed it never will.
  | { status: "absent" }
  // The business service could not tell, e.g. it did not answer.
  | { status: "inconclusive" };

export interface WriteOperationContext {
  customerId: string;
  // Results of the operations before this one, in order.
  earlier: readonly unknown[];
}

export interface WriteOperationDeclaration<ToolParameters = unknown, Parameters = unknown> {
  // The operation type, part of its operation ID.
  name: string;
  // This operation's own parameters, a JSON value: recorded in its intent and sent as recorded.
  parameters(tool: ToolParameters, context: WriteOperationContext): Parameters;
  send(request: WriteRequest<Parameters>): Promise<WriteOutcome>;
  // Whether the write with this operation ID took effect. Asked only once the business service
  // can no longer commit it (past its deadline and a margin), so that "absent" is final.
  verify(request: VerificationRequest<Parameters>): Promise<VerificationOutcome>;
}

// One call writes through its operations in order, under one confirmation (ADR 0003).
export interface WriteToolDeclaration<Parameters extends z.ZodType = z.ZodType> {
  kind: "write";
  name: string;
  description: string;
  parameters: Parameters;
  // Brings parsed parameters to their one written form, e.g. collapsing whitespace: what the
  // customer confirms, the confirmation binds, and operation IDs and write intents are made
  // from. The parsed parameters as they are by default.
  normalize?(parameters: z.output<Parameters>): z.output<Parameters>;
  // Whether a call needs the customer's confirmation of its normalized parameters first;
  // true by default.
  requiresConfirmation?: boolean;
  // What the first operation acts on. With the task and the operation type it derives that
  // operation's ID; each later operation's ID derives from the one before it.
  identity(parameters: z.output<Parameters>): unknown;
  operations: readonly WriteOperationDeclaration<z.output<Parameters>>[];
}

export type ToolDeclaration = ReadToolDeclaration | WriteToolDeclaration;

// A write tool's parameters as parsed by its schema, in their normalized form.
export function normalizedParameters(tool: WriteToolDeclaration, parsed: unknown): unknown {
  return tool.normalize === undefined ? parsed : tool.normalize(parsed);
}

export function requiresConfirmation(tool: WriteToolDeclaration): boolean {
  return tool.requiresConfirmation ?? true;
}

// A write intent as a human taking over a task is told about it.
export interface HandoffWriteIntent {
  tool: string;
  operation: string;
  operationId: string;
  state: WriteIntentState;
  parameters: unknown;
  // What the business service returned, once the write is known to have taken effect.
  result: unknown;
  // The business rejection, or why the intent itself was handed off.
  error: ToolError | null;
  // What verification concluded, for a write that was verified; null for one never verified.
  verification: "done" | "absent" | "inconclusive" | null;
  // Whether the write is in the business service: null where nobody can tell.
  tookEffect: boolean | null;
}

// What a task looks like as it goes to a human.
export interface HandoffSituation {
  // A code such as LEASE_EXPIRED or VERIFICATION_INCONCLUSIVE.
  reason: string;
  // What the reason stands for in the business's terms, where the business gave it: for
  // RECHECK_HANDOFF, the reason the assess hook handed the task off with.
  detail?: ToolError;
  writeIntents: readonly HandoffWriteIntent[];
}

// A volatile read whose result a recheck found changed. Results are in the form the model's
// context holds them: the value, or { error } for a structured error.
export interface ReadChange {
  tool: string;
  // As parsed by the tool's schema.
  parameters: unknown;
  before: unknown;
  after: unknown;
}

// One of the task's write intents, as verification left it.
export interface AssessedWrite {
  // Also the client ref the write was sent with (ADR 0005).
  operationId: string;
  tool: string;
  operation: string;
  state: WriteIntentState;
  parameters: unknown;
}

export interface AssessInput {
  customerId: string;
  changes: readonly ReadChange[];
  // Every write intent of the task, settled ones too: the operation IDs tell the task's own
  // writes apart from others' (ADR 0005), the states how far its writes got.
  writeIntents: readonly AssessedWrite[];
  // What the customer confirmed and nothing has invalidated since, if anything.
  confirmation: { tool: string; parameters: unknown } | undefined;
}

// What recovery does about changed business conditions (处置). The kernel enforces it:
// reconfirm invalidates the customer's confirmation; stop also cancels the writes not known to be
// in effect; handoff hands the task to a human. Each but continue tells the model why, as a notice.
export type Disposition =
  | { kind: "continue" }
  | { kind: Exclude<DispositionKind, "continue">; reason: ToolError };

// The kinds, as the rechecks table records them.
export type DispositionKind = (typeof dispositionKinds)[number];

export interface BusinessPackage {
  systemPrompt: string;
  tools: readonly ToolDeclaration[];
  // The handoff hook: the next step a human should take, by business rules from the write
  // intents and the reason, never by the model. A domain-neutral suggestion when absent.
  suggestNextStep?(situation: HandoffSituation): string;
  // Called by a recheck that found some volatile read changed (ADR 0004). Without it, every
  // change is taken as continue.
  assess?(input: AssessInput): Disposition;
}

// Keeps the parameter type of `run` tied to the schema at the declaration site.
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

// Keeps the parameter type of `send` tied to what `parameters` produces.
export function defineWriteOperation<ToolParameters, Parameters>(
  declaration: WriteOperationDeclaration<ToolParameters, Parameters>,
): WriteOperationDeclaration<ToolParameters> {
  return declaration;
}
