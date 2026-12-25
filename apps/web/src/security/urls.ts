const CLONE_HOSTS = new Set(["github.com", "gitlab.com", "example.invalid"]);

export function sanitizeUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }
    if (url.username || url.password) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

export function sanitizeCloneUrl(value: string): string | null {
  const sanitized = sanitizeUrl(value);
  if (!sanitized) return null;
  const url = new URL(sanitized);
  if (url.protocol !== "https:") return null;
  if (!CLONE_HOSTS.has(url.hostname.toLowerCase())) return null;
  return `https://${url.hostname.toLowerCase()}${url.pathname}`;
}
