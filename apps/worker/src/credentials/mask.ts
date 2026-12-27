export function maskSecret(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length <= 4) return "****";
  return `****${trimmed.slice(-4)}`;
}

export function maskCachedLogin(): string {
  return "cached Grok login";
}

export function looksLikeInferenceKey(secret: string): boolean {
  return secret.trim().toLowerCase().startsWith("xai-");
}

export function aliasValid(alias: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,62}$/.test(alias);
}
