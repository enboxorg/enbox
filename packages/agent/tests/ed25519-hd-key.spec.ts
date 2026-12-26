import { Convert } from '@enbox/common';
import { describe, expect, it } from 'bun:test';

import { Ed25519HdKey } from '../src/utils/ed25519-hd-key.js';

describe('Ed25519HdKey', () => {
  // Official SLIP-0010 Ed25519 Test Vector 1
  // https://github.com/satoshilabs/slips/blob/master/slip-0010.md#test-vector-1-for-ed25519
  const vector1Seed = Convert.hex('000102030405060708090a0b0c0d0e0f').toUint8Array();

  it('derives official SLIP-0010 Ed25519 Test Vector 1 keys identically', async () => {
    const master = await Ed25519HdKey.fromMasterSeed(vector1Seed);
    expect(master.depth).toBe(0);
    expect(master.index).toBe(0);
    expect(Convert.uint8Array(master.privateKey).toHex())
      .toBe('2b4be7f19ee27bbf30c667b642d5f4aa69fd169872f8fc3059c08ebae2eb19e7');
    expect(Convert.uint8Array(master.chainCode).toHex())
      .toBe('90046a93de5380a72b5e45010748567d5ea02bbf6522f979e05c0d8d8ca9fffb');
    expect(Convert.uint8Array(await master.getPublicKey()).toHex())
      .toBe('00a4b2856bfec510abab89753fac1ac0e1112364e7d250545963f135f2a33188ed');
    expect(Convert.uint8Array(await master.getPublicKeyRaw()).toHex())
      .toBe('a4b2856bfec510abab89753fac1ac0e1112364e7d250545963f135f2a33188ed');

    // m returns the master key itself
    expect(await master.derive('m')).toBe(master);

    // Chain m/0'
    const child0 = await master.derive('m/0\'');
    expect(child0.depth).toBe(1);
    expect(child0.index).toBe(0x80000000);
    expect(Convert.uint8Array(child0.privateKey).toHex())
      .toBe('68e0fe46dfb67e368c75379acec591dad19df3cde26e63b93a8e704f1dade7a3');
    expect(Convert.uint8Array(child0.chainCode).toHex())
      .toBe('8b59aa11380b624e81507a27fedda59fea6d0b779a778918a2fd3590e16e9c69');
    expect(Convert.uint8Array(await child0.getPublicKey()).toHex())
      .toBe('008c8a13df77a28f3445213a0f432fde644acaa215fc72dcdf300d5efaa85d350c');

    // Chain m/0'/1'/2'/2'/1000000000'
    const deep = await master.derive('m/0\'/1\'/2\'/2\'/1000000000\'');
    expect(deep.depth).toBe(5);
    expect(deep.index).toBe(0x80000000 + 1000000000);
    expect(Convert.uint8Array(deep.privateKey).toHex())
      .toBe('8f94d394a8e8fd6b1bc2f3f49f5c47e385281d5c17e65324b0f62483e37e8793');
    expect(Convert.uint8Array(deep.chainCode).toHex())
      .toBe('68789923a0cac2cd5a29172a475fe9e0fb14cd6adb5ad98a3fa70333e7afa230');
    expect(Convert.uint8Array(await deep.getPublicKey()).toHex())
      .toBe('003c24da049451555d51a7014a37337aa4e12d41e485abccfa46b47dfb2af54b7a');
  });

  it('rejects invalid seeds, keys, paths, and non-hardened indices', async () => {
    await expect(Ed25519HdKey.fromMasterSeed('not-bytes' as unknown as Uint8Array))
      .rejects.toThrow('expected Uint8Array');
    await expect(Ed25519HdKey.fromMasterSeed(new Uint8Array(15)))
      .rejects.toThrow('wrong seed length');
    await expect(Ed25519HdKey.fromMasterSeed(new Uint8Array(65)))
      .rejects.toThrow('wrong seed length');

    expect(() => new Ed25519HdKey({
      privateKey : new Uint8Array(16),
      chainCode  : new Uint8Array(32),
    })).toThrow('expected 32 bytes');
    expect(() => new Ed25519HdKey({
      privateKey : new Uint8Array(32),
      chainCode  : new Uint8Array(32),
      depth      : 0,
      index      : 1,
    })).toThrow('zero depth with non-zero index');

    const master = await Ed25519HdKey.fromMasterSeed(vector1Seed);
    await expect(master.derive('0\'')).rejects.toThrow('Path must start with m or M');
    await expect(master.derive('m/0')).rejects.toThrow('Non-hardened child derivation not possible');
    await expect(master.derive('m/abc\'')).rejects.toThrow('Invalid child index');
    await expect(master.derive('m/2147483648\'')).rejects.toThrow('Invalid index');
  });
});
