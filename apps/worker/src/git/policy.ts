export const PROTECTED_DEFAULT_BRANCHES = new Set(["main", "master"]);

const FORCE_MARKERS = ["--force", " -f", "--force-with-lease", "+refs/"];
const DESTRUCTIVE_MARKERS = [
  "git reset",
  "git clean",
  "git stash",
  "git pull",
  "git rebase",
  "git worktree",
  "git checkout --",
  "git restore",
  "filter-branch",
  "update-ref -d",
];

export type GitCommandClass = "allow" | "deny" | "needs_permission";

export function normalizeGitCommand(command: string): string {
  return command
    .trim()
    .replace(/\s+/g, " ")
    .replace(/\bgit\s+-C\s+\S+/gi, "git")
    .replace(/\bgit\s+-c\s+\S+/g, "git");
}

export function classifyGitCommand(command: string): GitCommandClass {
  const normalized = normalizeGitCommand(command);
  const lower = normalized.toLowerCase();
  if (lower === "") return "allow";
  if (FORCE_MARKERS.some((marker) => lower.includes(marker.trim()) || lower.includes(marker))) return "deny";
  if (/\bgit\s+push\b/.test(lower) && (/\s-f(\s|$)/.test(lower) || lower.includes("--force"))) return "deny";
  if (DESTRUCTIVE_MARKERS.some((marker) => lower.includes(marker))) return "deny";
  if (/\bgit\s+(commit|push|add|merge|cherry-pick|tag)\b/.test(lower)) return "needs_permission";
  return "allow";
}

export function parseGitPushTarget(command: string): { remote: string | null; branch: string | null } {
  const normalized = normalizeGitCommand(command);
  const match = normalized.match(/\bgit\s+push\b(.*)$/i);
  if (!match) return { remote: null, branch: null };
  const tokens = (match[1] ?? "")
    .trim()
    .split(/\s+/)
    .filter((token) => token !== "" && !token.startsWith("-"));
  const remote = tokens[0] ?? null;
  const ref = tokens[1] ?? null;
  const branch = ref?.includes(":") ? (ref.split(":").pop() ?? null) : ref;
  return {
    remote: remote && remote !== "HEAD" ? remote : null,
    branch: branch && branch !== "HEAD" ? branch.replace(/^refs\/heads\//, "") : null,
  };
}

export function permissionAnswerAllowsGit(kind: string, answer: Record<string, unknown>): boolean {
  if (kind !== "permission") return false;
  const decision = typeof answer.decision === "string" ? answer.decision : "";
  const optionId = typeof answer.optionId === "string" ? answer.optionId : "";
  if (decision === "deny" || optionId.includes("reject")) return false;
  return decision === "allow" || optionId.includes("allow");
}

export function assertSafeGitArgs(args: string[]): void {
  const joined = args.join(" ");
  if (classifyGitCommand(`git ${joined}`) === "deny") {
    throw new Error("destructive_git_denied");
  }
}

export function isPrivateCommitPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const base = normalized.split("/").pop() ?? normalized;
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (base === "worker.secret" || base === "journal.sqlite" || base === "worker.lock" || base === "profiles.json") return true;
  if (normalized.includes("/.git/") || normalized === ".git") return true;
  if (normalized === ".grok" || normalized.startsWith(".grok/") || normalized.includes("/.grok/")) return true;
  if (normalized.startsWith("uploads/") || normalized.includes("/uploads/")) return true;
  if (normalized.includes("agent-data") || normalized.includes("private-storage")) return true;
  return false;
}

export function approvedRemoteName(value: string | null | undefined): string {
  const remote = (value ?? "origin").trim();
  return remote === "" ? "origin" : remote;
}

export function isDefaultBranch(branch: string, defaultBranch: string | null): boolean {
  const current = branch.trim();
  if (current === "") return false;
  if (defaultBranch && current === defaultBranch) return true;
  return PROTECTED_DEFAULT_BRANCHES.has(current);
}
