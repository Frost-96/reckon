import { readFile, writeFile } from "node:fs/promises";
import {
  type ExecutionDb,
  getRun,
  listModelRecordings,
  type ModelResponse,
  modelRecordingSchema,
  RunNotFoundError,
} from "@reckon/kernel";
import { steps, tasks } from "@reckon/kernel/schema";
import { canonicalJson } from "@reckon/shared";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";

export const recordingFileSchema = modelRecordingSchema
  .extend({
    scenario: z.string().min(1),
    businessStart: z.iso.datetime({ offset: true }),
  })
  .strict();

export type RecordingFile = z.output<typeof recordingFileSchema>;

export class InvalidRecordingError extends Error {
  constructor(source: string, detail: string) {
    super(`Invalid recording ${source}:\n${detail}`);
    this.name = "InvalidRecordingError";
  }
}

export class NotARealModelRunError extends Error {
  constructor(runId: string) {
    super(`Run ${runId} did not call a real model, so it has no recording`);
    this.name = "NotARealModelRunError";
  }
}

export class ConflictingRecordingError extends Error {
  readonly requestHash: string;

  constructor(requestHash: string) {
    super(
      `Request ${requestHash} has two written model steps that differ; the recording cannot hold both`,
    );
    this.name = "ConflictingRecordingError";
    this.requestHash = requestHash;
  }
}

export class MissingRecordingError extends Error {
  constructor(taskId: string, seq: number) {
    super(`Model step ${seq} of task ${taskId} has no recorded chunks`);
    this.name = "MissingRecordingError";
  }
}

interface WrittenModelStep {
  taskId: string;
  seq: number;
  attempt: number;
  output: ModelResponse;
}

async function writtenModelSteps(db: ExecutionDb, runId: string): Promise<WrittenModelStep[]> {
  const rows = await db
    .select({
      taskId: steps.taskId,
      seq: steps.seq,
      attempt: steps.attempt,
      output: steps.output,
    })
    .from(steps)
    .innerJoin(tasks, eq(tasks.id, steps.taskId))
    .where(and(eq(tasks.runId, runId), eq(steps.kind, "model")))
    .orderBy(asc(tasks.createdAt), asc(tasks.id), asc(steps.seq));
  return rows.map((row) => ({ ...row, output: row.output as ModelResponse }));
}

export async function exportRecording(db: ExecutionDb, runId: string): Promise<RecordingFile> {
  const run = await getRun(db, runId);
  if (run === undefined) {
    throw new RunNotFoundError(runId);
  }
  const { model, clock } = run.config;
  if (model.kind !== "real" || clock === undefined) {
    throw new NotARealModelRunError(runId);
  }
  const recorded = await listModelRecordings(db, runId);
  const calls = new Map<string, { output: string; request: unknown; chunks: unknown[] }>();
  for (const step of await writtenModelSteps(db, runId)) {
    const { requestHash } = step.output;
    const attempt = recorded.find(
      (recording) =>
        recording.taskId === step.taskId &&
        recording.attempt === step.attempt &&
        recording.requestHash === requestHash,
    );
    if (requestHash === undefined || attempt === undefined) {
      throw new MissingRecordingError(step.taskId, step.seq);
    }
    const output = canonicalJson(step.output);
    const earlier = calls.get(requestHash);
    if (earlier !== undefined && earlier.output !== output) {
      throw new ConflictingRecordingError(requestHash);
    }
    if (earlier === undefined) {
      calls.set(requestHash, { output, request: attempt.request, chunks: attempt.chunks });
    }
  }
  return recordingFileSchema.parse({
    scenario: run.scenario,
    businessStart: clock.logicalStart,
    model: model.model,
    calls: [...calls.values()].map(({ request, chunks }) => ({ request, chunks })),
  });
}

export async function writeRecordingFile(path: string, recording: RecordingFile): Promise<void> {
  await writeFile(path, `${JSON.stringify(recording, null, 2)}\n`);
}

export async function loadRecordingFile(path: string): Promise<RecordingFile> {
  let json: unknown;
  try {
    json = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new InvalidRecordingError(path, String(error));
  }
  const parsed = recordingFileSchema.safeParse(json);
  if (!parsed.success) {
    throw new InvalidRecordingError(path, z.prettifyError(parsed.error));
  }
  return parsed.data;
}
