import { Ed25519 } from '@enbox/crypto';

const HARDENED_OFFSET = 0x80000000;
const MASTER_SECRET = new TextEncoder().encode('ed25519 seed');
const ZERO = new Uint8Array([0]);

type Ed25519HdKeyOptions = {
  chainCode: Uint8Array;
  depth?: number;
  index?: number;
  privateKey: Uint8Array;
};

function assertBytes(bytes: Uint8Array, length?: number): void {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('Ed25519HdKey: expected Uint8Array');
  }
  if (length !== undefined && bytes.length !== length) {
    throw new RangeError(`Ed25519HdKey: expected ${length} bytes, got ${bytes.length}`);
  }
}

function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  let totalLength = 0;
  for (const array of arrays) {
    totalLength += array.length;
  }

  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const array of arrays) {
    result.set(array, offset);
    offset += array.length;
  }

  return result;
}

function toU32(n: number): Uint8Array {
  if (!Number.isSafeInteger(n) || n < 0 || n > 2 ** 32 - 1) {
    throw new Error(`Invalid number=${n}. Should be from 0 to 2 ** 32 - 1`);
  }

  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(0, n, false);
  return bytes;
}

async function hmacSha512(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    key as BufferSource,
    { name: 'HMAC', hash: 'SHA-512' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, data as BufferSource);
  return new Uint8Array(signature);
}

/**
 * Minimal SLIP-0010 Ed25519 HD key derivation used by {@link HdIdentityVault}.
 */
export class Ed25519HdKey {
  public readonly chainCode: Uint8Array;
  public readonly depth: number;
  public readonly index: number;
  public readonly privateKey: Uint8Array;

  public static async fromMasterSeed(seed: Uint8Array): Promise<Ed25519HdKey> {
    assertBytes(seed);
    if (8 * seed.length < 128 || 8 * seed.length > 512) {
      throw new Error(
        `Ed25519HdKey: wrong seed length=${seed.length}. Should be between 128 and 512 bits; 256 bits is advised)`
      );
    }

    const digest = await hmacSha512(MASTER_SECRET, seed);
    return new Ed25519HdKey({
      chainCode  : digest.slice(32),
      privateKey : digest.slice(0, 32),
    });
  }

  public constructor({ chainCode, depth = 0, index = 0, privateKey }: Ed25519HdKeyOptions) {
    assertBytes(privateKey, 32);
    assertBytes(chainCode, 32);

    if (depth === 0 && index !== 0) {
      throw new Error('Ed25519HdKey: zero depth with non-zero index');
    }

    this.chainCode = chainCode;
    this.depth = depth;
    this.index = index;
    this.privateKey = privateKey;
  }

  public async getPublicKeyRaw(): Promise<Uint8Array> {
    const privateKey = await Ed25519.bytesToPrivateKey({ privateKeyBytes: this.privateKey });
    const publicKey = await Ed25519.getPublicKey({ key: privateKey });
    return Ed25519.publicKeyToBytes({ publicKey });
  }

  public async getPublicKey(): Promise<Uint8Array> {
    return concatBytes(ZERO, await this.getPublicKeyRaw());
  }

  public async derive(path: string): Promise<Ed25519HdKey> {
    if (!/^[mM]'?/.test(path)) {
      throw new Error('Path must start with m or M');
    }
    if (/^[mM]'?$/.test(path)) {
      return this;
    }

    const parts = path.replace(/^[mM]'?\//, '').split('/');
    let current: Ed25519HdKey = this;
    for (const part of parts) {
      current = await current.deriveChild(Ed25519HdKey.parseChildIndex(part));
    }
    return current;
  }

  public async deriveChild(index: number): Promise<Ed25519HdKey> {
    if (index < HARDENED_OFFSET) {
      throw new Error(`Non-hardened child derivation not possible for Ed25519 (index=${index})`);
    }

    const digest = await hmacSha512(this.chainCode, concatBytes(ZERO, this.privateKey, toU32(index)));
    return new Ed25519HdKey({
      chainCode  : digest.slice(32),
      depth      : this.depth + 1,
      index,
      privateKey : digest.slice(0, 32),
    });
  }

  private static parseChildIndex(part: string): number {
    const match = /^(\d+)('?)$/.exec(part);
    if (match?.length !== 3) {
      throw new Error(`Invalid child index: ${part}`);
    }

    let index = Number(match[1]);
    if (!Number.isSafeInteger(index) || index >= HARDENED_OFFSET) {
      throw new Error('Invalid index');
    }

    if (match[2] === '\'') {
      index += HARDENED_OFFSET;
    }

    return index;
  }
}
