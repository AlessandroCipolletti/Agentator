import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";

export function canonicalize(inputPath) {
  const absolute = resolve(inputPath);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

export function isInsideRoot(candidate, root) {
  const canonicalCandidate = canonicalize(candidate);
  const canonicalRoot = canonicalize(root);
  return canonicalCandidate === canonicalRoot || canonicalCandidate.startsWith(canonicalRoot + sep);
}

export function classifyAccess(candidate, scope) {
  const canonical = canonicalize(candidate);
  for (const denied of scope.deny ?? []) {
    if (isInsideRoot(canonical, denied) || canonical === canonicalize(denied)) {
      return { allowed: false, reason: "deny", canonical };
    }
  }
  for (const writable of scope.readWrite ?? []) {
    if (isInsideRoot(canonical, writable)) {
      return { allowed: true, mode: "readWrite", canonical };
    }
  }
  for (const readable of scope.readOnly ?? []) {
    if (isInsideRoot(canonical, readable)) {
      return { allowed: true, mode: "readOnly", canonical };
    }
  }
  return { allowed: false, reason: "outside-scope", canonical };
}

export function macOsAliases(inputPath) {
  const canonical = canonicalize(inputPath);
  const aliases = new Set([inputPath, canonical]);
  if (canonical.startsWith("/private/tmp/") || canonical === "/private/tmp") {
    aliases.add(canonical.replace("/private/tmp", "/tmp"));
  }
  if (canonical.startsWith("/tmp/") || canonical === "/tmp") {
    aliases.add(`/private${canonical}`);
  }
  if (canonical.startsWith("/Users/")) {
    aliases.add(`/System/Volumes/Data${canonical}`);
  }
  return [...aliases];
}
