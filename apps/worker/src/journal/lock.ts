import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";

export function acquireProcessLock(agentDataDir: string): () => void {
  const path = join(agentDataDir, "worker.lock");
  const writeLock = () => {
    const fd = openSync(path, "wx");
    writeSync(fd, String(process.pid));
    closeSync(fd);
  };
  try {
    writeLock();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !existsSync(path)) {
      throw error;
    }
    const pid = Number(readFileSync(path, "utf8").trim());
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
        throw new Error("Another worker process already holds the dispatch lock");
      } catch (lockError) {
        if ((lockError as NodeJS.ErrnoException).code !== "ESRCH") {
          throw lockError;
        }
      }
    }
    unlinkSync(path);
    writeLock();
  }
  return () => {
    try {
      unlinkSync(path);
    } catch {
      // lock already released
    }
  };
}
