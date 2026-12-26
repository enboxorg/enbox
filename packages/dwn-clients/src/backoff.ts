/**
 * Computes a jittered exponential backoff delay in milliseconds for a
 * 0-indexed retry/reconnect attempt: `min(baseDelayMs * 2^attempt, maxDelayMs)`
 * with uniform random jitter in `[delay / 2, delay)`.
 */
export function computeBackoffDelay(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  const exponentialDelay = Math.min(baseDelayMs * Math.pow(2, attempt), maxDelayMs);
  const halfDelay = Math.floor(exponentialDelay / 2);
  return halfDelay + (crypto.getRandomValues(new Uint32Array(1))[0] % (halfDelay || 1));
}
