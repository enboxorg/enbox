/** Maximum signed 32-bit timer delay supported by JS runtimes without overflow. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/** Creates the standard timeout error thrown when a request budget expires. */
export function createTimeoutError(): DOMException {
  return new DOMException('request timed out', 'TimeoutError');
}

/** Returns the signal's abort reason, falling back to a standard `AbortError`. */
export function getAbortReason(signal: AbortSignal): unknown {
  return signal.reason !== undefined
    ? signal.reason
    : new DOMException('The operation was aborted.', 'AbortError');
}

/** Validates an optional caller-provided timeout budget in milliseconds. */
export function validateTimeoutMs(timeoutMs: number | undefined): void {
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) {
    throw new TypeError(`Invalid timeoutMs: ${timeoutMs}`);
  }
}

/**
 * Computes a monotonic `performance.now()` deadline for a validated optional
 * `timeoutMs` budget. Throws `TypeError` for invalid values (negative, `NaN`,
 * or infinite) and `TimeoutError` for `0`.
 */
export function createRequestDeadline(timeoutMs: number | undefined): number | undefined {
  validateTimeoutMs(timeoutMs);
  if (timeoutMs === undefined) {
    return undefined;
  }
  if (timeoutMs === 0) {
    throw createTimeoutError();
  }
  return performance.now() + timeoutMs;
}

/**
 * Computes the remaining positive timeout budget in milliseconds from
 * `deadline` (capped at `timeoutMs`). Throws `TimeoutError` once expired.
 */
export function remainingTimeoutMs(
  timeoutMs: number | undefined,
  deadline: number | undefined,
): number | undefined {
  if (timeoutMs === undefined || deadline === undefined) {
    return undefined;
  }

  const remaining = deadline - performance.now();
  if (remaining <= 0) {
    throw createTimeoutError();
  }

  return Math.min(timeoutMs, Math.ceil(remaining));
}

/** Throws the abort reason or a timeout error if `signal` or `deadline` has expired. */
export function throwIfAbortedOrExpired(signal?: AbortSignal, deadline?: number): void {
  if (signal?.aborted) {
    throw getAbortReason(signal);
  }
  if (deadline !== undefined && deadline - performance.now() <= 0) {
    throw createTimeoutError();
  }
}
