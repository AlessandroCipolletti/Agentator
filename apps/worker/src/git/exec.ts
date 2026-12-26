import { execFileSync } from "node:child_process";

const GIT_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_CONFIG_NOSYSTEM: "1",
};

export function gitExec(cwd: string, args: string[], timeoutMs = 8000): string {
  return execFileSync("git", ["-C", cwd, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
    encoding: "utf8",
    timeout: timeoutMs,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...GIT_ENV },
  }).replace(/\s+$/, "");
}

export function gitExecAllowFail(cwd: string, args: string[], timeoutMs = 8000): { ok: boolean; stdout: string; stderr: string } {
  try {
    return { ok: true, stdout: gitExec(cwd, args, timeoutMs), stderr: "" };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: typeof err.stdout === "string" ? err.stdout.replace(/\s+$/, "") : "",
      stderr: typeof err.stderr === "string" ? err.stderr : (err.message ?? "git_failed"),
    };
  }
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
