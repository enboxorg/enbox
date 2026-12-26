import type { AbstractLevel } from 'abstract-level';

/** Key representation accepted by the Level-backed stores. */
export type LevelKey = string | Buffer | Uint8Array;

/** String-keyed, string-valued LevelDB sublevel used for JSON store entries. */
export type LevelStringSublevel = AbstractLevel<LevelKey, string, string>;

/** Returns whether a LevelDB error indicates a missing key (`LEVEL_NOT_FOUND`). */
function isLevelNotFoundError(error: unknown): boolean {
  return (error as { code?: string }).code === 'LEVEL_NOT_FOUND';
}

/** Reads a raw string value from a Level sublevel, returning `undefined` when missing. */
export async function getLevelString(
  sublevel: LevelStringSublevel,
  key: string,
): Promise<string | undefined> {
  try {
    return await sublevel.get(key);
  } catch (error: unknown) {
    if (isLevelNotFoundError(error)) {
      return undefined;
    }
    throw error;
  }
}

/** Reads and JSON-parses an entry from a Level sublevel, returning `undefined` when missing. */
export async function getLevelJson<T>(
  sublevel: LevelStringSublevel,
  key: string,
): Promise<T | undefined> {
  const value = await getLevelString(sublevel, key);
  return value === undefined ? undefined : JSON.parse(value) as T;
}

/** JSON-serializes and writes an entry to a Level sublevel. */
export async function putLevelJson<T>(
  sublevel: LevelStringSublevel,
  key: string,
  value: T,
): Promise<void> {
  await sublevel.put(key, JSON.stringify(value));
}

/** Deletes a key from a Level sublevel, ignoring `LEVEL_NOT_FOUND`. */
export async function deleteLevelKey(
  sublevel: LevelStringSublevel,
  key: string,
): Promise<void> {
  try {
    await sublevel.del(key);
  } catch (error: unknown) {
    if (!isLevelNotFoundError(error)) {
      throw error;
    }
  }
}

/** Deletes a key if present and returns whether an entry existed. */
export async function deleteExistingLevelKey(
  sublevel: LevelStringSublevel,
  key: string,
): Promise<boolean> {
  const existing = await getLevelString(sublevel, key);
  if (existing === undefined) {
    return false;
  }
  await deleteLevelKey(sublevel, key);
  return true;
}

/** Reads and JSON-parses all entries from a Level sublevel iterator. */
export async function readLevelJsonEntries<T>(
  entries: AsyncIterable<[string, string]>,
): Promise<T[]> {
  const values: T[] = [];
  for await (const [, value] of entries) {
    values.push(JSON.parse(value) as T);
  }
  return values;
}

/** Prefix key range covering every `tenantDid|...` entry in a pipe-delimited sublevel. */
export function tenantPipeKeyRange(tenantDid: string): { gte: string; lte: string } {
  return {
    gte : `${tenantDid}|`,
    lte : `${tenantDid}|\xff`,
  };
}

/** Deletes every `tenantDid|...` entry in a pipe-delimited sublevel. */
export async function clearTenantPipeEntries(
  sublevel: LevelStringSublevel,
  tenantDid: string,
): Promise<void> {
  await sublevel.clear(tenantPipeKeyRange(tenantDid));
}

/** Builds a pipe-delimited `(tenantDid, messageCid, remoteEndpoint)` compound key. */
export function buildSyncMessageLevelKey(
  tenantDid: string,
  messageCid: string,
  remoteEndpoint: string,
): string {
  return `${tenantDid}|${messageCid}|${remoteEndpoint}`;
}
