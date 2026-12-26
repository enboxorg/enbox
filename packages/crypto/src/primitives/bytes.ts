/**
 * Checks whether every byte in `bytes` is zero without short-circuiting.
 */
export function isAllZeroBytes(bytes: Uint8Array): boolean {
  let nonZeroAccumulator = 0;
  for (const byte of bytes) {
    nonZeroAccumulator |= byte;
  }
  return nonZeroAccumulator === 0;
}
