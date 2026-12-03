import { setTimeout as sleep } from "node:timers/promises";
import { connectExecutionDb, isTakenOver } from "@reckon/kernel";
import { requireEnv } from "@reckon/shared";
import pg from "pg";

const [pid, taskId, owner] = process.argv.slice(2);
if (pid === undefined || taskId === undefined || owner === undefined) {
  console.error("Usage: node wake-after-takeover.ts <pid> <taskId> <owner>");
  process.exit(2);
}

const longestStallMs = 120_000;
const pollIntervalMs = 100;

const pool = new pg.Pool({ connectionString: requireEnv("EXECUTION_DATABASE_URL"), max: 1 });
const db = connectExecutionDb(pool);
const stalledAt = Date.now();
let takenOver = false;
try {
  while (!takenOver && Date.now() - stalledAt < longestStallMs) {
    await sleep(pollIntervalMs);
    takenOver = await isTakenOver(db, { taskId, owner }).catch((error: unknown) => {
      console.error(error);
      return false;
    });
  }
} finally {
  process.kill(Number(pid), "SIGCONT");
  console.log(
    `${owner} woken on task ${taskId} after ${Date.now() - stalledAt} ms, ` +
      (takenOver ? "taken over by a peer" : "never taken over"),
  );
  await pool.end();
}
