import { RunNotFoundError } from "@reckon/kernel";
import {
  ConflictingRecordingError,
  exportRecording,
  MissingRecordingError,
  NotARealModelRunError,
  writeRecordingFile,
} from "./recording-file.ts";
import { connectToStack } from "./stack-environment.ts";

const usage = "Usage: pnpm recording export <runId> <recording.json>";
const [command, runId, path, ...extra] = process.argv.slice(2);
if (command !== "export" || runId === undefined || path === undefined || extra.length > 0) {
  console.error(usage);
  process.exit(2);
}

const stack = connectToStack();
try {
  const recording = await exportRecording(stack.environment.executionDb, runId);
  await writeRecordingFile(path, recording);
  console.log(
    `Wrote ${recording.calls.length} recorded model calls of ${recording.scenario} to ${path}.`,
  );
} catch (error) {
  const known = [
    RunNotFoundError,
    NotARealModelRunError,
    ConflictingRecordingError,
    MissingRecordingError,
  ];
  if (!known.some((kind) => error instanceof kind)) {
    throw error;
  }
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await stack.close();
}
