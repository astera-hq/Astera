const usedNonces = new Map<string, { expiresAt: number; timeout: NodeJS.Timeout }>();
const CHALLENGE_TTL_SECONDS = 600;

function cleanupNonce(nonce: string) {
  const entry = usedNonces.get(nonce);
  if (entry) {
    clearTimeout(entry.timeout);
    usedNonces.delete(nonce);
  }
}

export function markNonceUsed(nonce: string): boolean {
  if (usedNonces.has(nonce)) return false;

  const expiresAt = Date.now() + CHALLENGE_TTL_SECONDS * 1000;
  const timeout = setTimeout(() => cleanupNonce(nonce), CHALLENGE_TTL_SECONDS * 1000);

  usedNonces.set(nonce, { expiresAt, timeout });
  return true;
}

export function isNonceUsed(nonce: string): boolean {
  const entry = usedNonces.get(nonce);
  if (!entry) return false;

  if (Date.now() > entry.expiresAt) {
    cleanupNonce(nonce);
    return false;
  }

  return true;
}
