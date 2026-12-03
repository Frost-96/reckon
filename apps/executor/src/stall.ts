import { spawn } from "node:child_process";
import { join } from "node:path";

const waker = join(import.meta.dirname, "wake-after-takeover.ts");

export function stallUntilTakenOver(taskId: string, owner: string): void {
  spawn(process.execPath, [waker, String(process.pid), taskId, owner], {
    detached: true,
    stdio: ["ignore", "inherit", "inherit"],
  }).unref();
  process.kill(process.pid, "SIGSTOP");
}
