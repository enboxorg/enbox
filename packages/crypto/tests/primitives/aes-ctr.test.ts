import type { Jwk, JwkParamsOctPrivate } from '../../src/jose/jwk.js';

import { Convert } from '@enbox/common';
import sinon from 'sinon';
import { describe, expect, it } from 'bun:test';

import { AesCtr } from '../../src/primitives/aes-ctr.js';
import AesCtrDecryptTestVector from '../fixtures/test-vectors/aes-ctr/decrypt.json' with { type: 'json' };
import AesCtrEncryptTestVector from '../fixtures/test-vectors/aes-ctr/encrypt.json' with { type: 'json' };
import { isChrome } from '../utils/runtimes.js';

describe('AesCtr', () => {
  describe('bytesToPrivateKey()', () => {
    it('returns a private key in JWK format', async () => {
      const privateKeyBytes = Convert.hex('ffbd52af5980bd3870cdc3f3634980ae9d15b33440f63f79799eb8ca2329117f').toUint8Array();
      const privateKey = await AesCtr.bytesToPrivateKey({ privateKeyBytes });

      expect(privateKey).toHaveProperty('k');
      expect(privateKey).toHaveProperty('kid');
      expect(privateKey).toHaveProperty('kty', 'oct');
    });

    it('returns the expected JWK given byte array input', async () => {
      const privateKeyBytes = Convert.hex('2fbd52af5980bd3870cdc3f3634980ae9d15b33440f63f79799eb8ca2329117f').toUint8Array();

      const privateKey = await AesCtr.bytesToPrivateKey({ privateKeyBytes });

      const expectedOutput: Jwk = {
        k   : 'L71Sr1mAvThwzcPzY0mArp0VszRA9j95eZ64yiMpEX8',
        kty : 'oct',
        kid : '6oEQ2tFk2QI4_Lz8uxQpT4_Qce6f9ceS3ZD76nqd_qg'
      };
      expect(privateKey).toEqual(expectedOutput);
    });
  });

  describe('decrypt', () => {
    it('accepts ciphertext input as Uint8Array', async () => {
      const data = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
      const privateKey = await AesCtr.generateKey({ length: 256 });

      const ciphertext = await AesCtr.decrypt({ counter: new Uint8Array(16), data, key: privateKey, length: 128 });
      expect(ciphertext).toBeInstanceOf(Uint8Array);
    });

    for (const vector of AesCtrDecryptTestVector.vectors) {
      it(vector.description, async () => {
        const privateKeyBytes = Convert.hex(vector.input.key).toUint8Array();
        const privateKey = await AesCtr.bytesToPrivateKey({ privateKeyBytes });

        // Skip the test if the key length is 192 bits and the runtime is Chrome browser.
        if (isChrome && privateKeyBytes.length === 24) { return; }

        const ciphertext = await AesCtr.decrypt({
          key     : privateKey,
          data    : Convert.hex(vector.input.data).toUint8Array(),
          counter : Convert.hex(vector.input.counter).toUint8Array(),
          length  : vector.input.length
        });

        expect(ciphertext).toEqual(Convert.hex(vector.output).toUint8Array());
      });
    }

    it('throws an error if the initial counter block is not 128 bits in length', async () => {
      // Setup.
      const data = new Uint8Array(8);
      const key: Jwk = { k: 'k', kty: 'oct' };

      for (const counterLength of [64, 192, 256]) {
        const counter = new Uint8Array(counterLength);
        try {
          // Test the method.
          await AesCtr.decrypt({ key, data, counter, length: 128 });
          throw new Error('expected an error to be thrown due to invalid counter length');

        } catch (error: any) {
          // Validate the result.
          expect(error.message).toContain(`counter must be 128 bits`);
        }
      }
    });

    it('throws an error if the counter length is not in the range 1 to 128 bits', async () => {
      // Setup.
      const data = new Uint8Array(8);
      const counter = new Uint8Array(16);
      // const key: Jwk = { k: 'k', kty: 'oct' };
      const key = await AesCtr.generateKey({ length: 256 });

      for (const length of [0, 129, 256]) {
        try {
          // Test the method.
          await AesCtr.decrypt({ key, data, counter, length });
          throw new Error('expected an error to be thrown due to invalid length property');

        } catch (error: any) {
          // Validate the result.
          expect(error.message).toContain(`must be in the range 1 to 128`);
        }
      }
    });
  });

  describe('encrypt', () => {
    it('accepts plaintext input as Uint8Array', async () => {
      const data = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
      const privateKey = await AesCtr.generateKey({ length: 256 });
      // Uint8Array
      const ciphertext = await AesCtr.encrypt({ counter: new Uint8Array(16), data, key: privateKey, length: 128 });
      expect(ciphertext).toBeInstanceOf(Uint8Array);
    });

    for (const vector of AesCtrEncryptTestVector.vectors) {
      it(vector.description, async () => {
        const privateKeyBytes = Convert.hex(vector.input.key).toUint8Array();
        const privateKey = await AesCtr.bytesToPrivateKey({ privateKeyBytes });

        // Skip the test if the key length is 192 bits and the runtime is Chrome browser.
        if (isChrome && privateKeyBytes.length === 24) { return; }

        const ciphertext = await AesCtr.encrypt({
          key     : privateKey,
          data    : Convert.hex(vector.input.data).toUint8Array(),
          counter : Convert.hex(vector.input.counter).toUint8Array(),
          length  : vector.input.length
        });

        expect(ciphertext).toEqual(Convert.hex(vector.output).toUint8Array());
      });
    }

    it('throws an error if the initial counter block is not 128 bits in length', async () => {
      // Setup.
      const data = new Uint8Array(8);
      const key = await AesCtr.generateKey({ length: 256 });

      for (const counterLength of [64, 192, 256]) {
        const counter = new Uint8Array(counterLength);
        try {
          // Test the method.
          await AesCtr.encrypt({ key, data, counter, length: 128 });
          throw new Error('expected an error to be thrown due to invalid counter length');

        } catch (error: any) {
          // Validate the result.
          expect(error.message).toContain(`counter must be 128 bits`);
        }
      }
    });

    it('throws an error if the counter length is not in the range 1 to 128 bits', async () => {
      // Setup.
      const data = new Uint8Array(8);
      const counter = new Uint8Array(16);
      // const key: Jwk = { k: 'k', kty: 'oct' };
      const key = await AesCtr.generateKey({ length: 256 });

      for (const length of [0, 129, 256]) {
        try {
          // Test the method.
          await AesCtr.encrypt({ key, data, counter, length });
          throw new Error('expected an error to be thrown due to invalid length property');

        } catch (error: any) {
          // Validate the result.
          expect(error.message).toContain(`must be in the range 1 to 128`);
        }
      }
    });
  });

  describe('generateKey()', () => {
    it('returns a private key in JWK format', async () => {
      const privateKey = await AesCtr.generateKey({ length: 256 });

      expect(privateKey).toHaveProperty('k');
      expect(privateKey).toHaveProperty('kid');
      expect(privateKey).toHaveProperty('kty', 'oct');
    });

    it('supports key lengths of 128 and 256 bits in all supported runtimes', async () => {
      let privateKey: Jwk;
      let privateKeyBytes: Uint8Array;

      // 128 bits
      privateKey = await AesCtr.generateKey({ length: 128 }) as JwkParamsOctPrivate;
      privateKeyBytes = Convert.base64Url(privateKey.k!).toUint8Array();
      expect(privateKeyBytes.byteLength).toBe(16);

      // 256 bits
      privateKey = await AesCtr.generateKey({ length: 256 }) as JwkParamsOctPrivate;
      privateKeyBytes = Convert.base64Url(privateKey.k!).toUint8Array();
      expect(privateKeyBytes.byteLength).toBe(32);
    });

    it.skipIf(isChrome)('supports key lengths of 192 bits in all supported runtimes except Chrome browser', async () => {
      // 192 bits
      const privateKey: Jwk = await AesCtr.generateKey({ length: 192 }) as JwkParamsOctPrivate;
      const privateKeyBytes: Uint8Array = Convert.base64Url(privateKey.k!).toUint8Array();
      expect(privateKeyBytes.byteLength).toBe(24);
    });

    it('throws an error if the key length is invalid', async () => {
      for (const length of [32, 64, 100, 512]) {
        try {
          // Test the method.
          // @ts-expect-error because invalid tag lengths are being tested
          await AesCtr.generateKey({ length });
          throw new Error('expected an error to be thrown due to invalid key length');

        } catch (error: any) {
          // Validate the result.
          expect(error.message).toContain(`key length is invalid`);
        }
      }
    });
  });

  describe('privateKeyToBytes()', () => {
    it('returns a private key as a byte array', async () => {
      const privateKey = await AesCtr.generateKey({ length: 128 });
      const privateKeyBytes = await AesCtr.privateKeyToBytes({ privateKey });

      expect(privateKeyBytes).toBeInstanceOf(Uint8Array);
    });

    it('returns the expected byte array for JWK input', async () => {
      const privateKey: Jwk = {
        k   : 'L71Sr1mAvThwzcPzY0mArp0VszRA9j95eZ64yiMpEX8',
        kty : 'oct',
        kid : '6oEQ2tFk2QI4_Lz8uxQpT4_Qce6f9ceS3ZD76nqd_qg'
      };
      const privateKeyBytes = await AesCtr.privateKeyToBytes({ privateKey });

      expect(privateKeyBytes).toBeInstanceOf(Uint8Array);
      const expectedOutput = Convert.hex('2fbd52af5980bd3870cdc3f3634980ae9d15b33440f63f79799eb8ca2329117f').toUint8Array();
      expect(privateKeyBytes).toEqual(expectedOutput);
    });

    it('throws an error when provided an asymmetric public key', async () => {
      const publicKey: Jwk = {
        crv : 'Ed25519',
        kty : 'OKP',
        x   : 'PUAXw-hDiVqStwqnTRt-vJyYLM8uxJaMwM1V8Sr0Zgw',
      };

      await expect(
        AesCtr.privateKeyToBytes({ privateKey: publicKey })
      ).rejects.toThrow('provided key is not a valid oct private key');
    });
  });

  describe('encryptStream() and decryptStream()', () => {
    function streamFromChunks(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
      let index = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller): void {
          if (index < chunks.length) {
            controller.enqueue(chunks[index++]);
          } else {
            controller.close();
          }
        },
      });
    }

    function splitIntoChunks(data: Uint8Array, sizes: number[]): Uint8Array[] {
      const chunks: Uint8Array[] = [];
      let offset = 0;
      let sizeIndex = 0;
      while (offset < data.byteLength) {
        const size = sizes[sizeIndex % sizes.length];
        sizeIndex++;
        if (size === 0) {
          chunks.push(new Uint8Array(0));
          continue;
        }
        const end = Math.min(offset + size, data.byteLength);
        chunks.push(data.subarray(offset, end));
        offset = end;
      }
      return chunks;
    }

    async function collectStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
      const reader = stream.getReader();
      const chunks: Uint8Array[] = [];
      let totalLength = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        chunks.push(value);
        totalLength += value.byteLength;
      }
      const result = new Uint8Array(totalLength);
      let offset = 0;
      for (const chunk of chunks) {
        result.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return result;
    }

    it('matches NIST 800-38A encrypt and decrypt vectors', async () => {
      for (const vector of AesCtrEncryptTestVector.vectors) {
        const privateKeyBytes = Convert.hex(vector.input.key).toUint8Array();
        if (isChrome && privateKeyBytes.length === 24) { continue; }
        const key = await AesCtr.bytesToPrivateKey({ privateKeyBytes });
        const plaintext = Convert.hex(vector.input.data).toUint8Array();
        const counter = Convert.hex(vector.input.counter).toUint8Array();
        const expectedCiphertext = Convert.hex(vector.output).toUint8Array();

        const encryptedStream = await AesCtr.encryptStream({
          counter,
          data   : streamFromChunks(splitIntoChunks(plaintext, [7, 15, 1, 17])),
          key,
          length : vector.input.length,
        });
        const ciphertext = await collectStream(encryptedStream);
        expect(ciphertext).toEqual(expectedCiphertext);

        const decryptedStream = await AesCtr.decryptStream({
          counter,
          data   : streamFromChunks(splitIntoChunks(ciphertext, [3, 16, 13, 1])),
          key,
          length : vector.input.length,
        });
        const recovered = await collectStream(decryptedStream);
        expect(recovered).toEqual(plaintext);
      }
    });

    it('matches AesCtr.encrypt() and AesCtr.decrypt() across arbitrary chunk splits', async () => {
      const key = await AesCtr.generateKey({ length: 256 });
      const counter = Convert.hex('00112233445566778899aabbccddeeff').toUint8Array();
      const plaintext = new Uint8Array(257);
      for (let i = 0; i < plaintext.byteLength; i++) {
        plaintext[i] = (i * 31 + 17) & 0xff;
      }

      const expectedCiphertext = await AesCtr.encrypt({ counter, data: plaintext, key, length: 128 });

      // Deterministic pseudo-random chunk sizes covering sub-block, exact-block, and multi-block splits.
      let seed = 0x12345678;
      const randomSizes: number[] = [];
      for (let i = 0; i < 64; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        randomSizes.push((seed % 49) + 1);
      }

      const splitPatterns: number[][] = [
        [1],
        [7],
        [15],
        [16],
        [17],
        [0, 5, 0, 11, 0, 17, 0, 33],
        randomSizes,
      ];

      for (const sizes of splitPatterns) {
        const encrypted = await collectStream(await AesCtr.encryptStream({
          counter,
          data   : streamFromChunks(splitIntoChunks(plaintext, sizes)),
          key,
          length : 128,
        }));
        expect(encrypted).toEqual(expectedCiphertext);

        const decrypted = await collectStream(await AesCtr.decryptStream({
          counter,
          data   : streamFromChunks(splitIntoChunks(encrypted, [...sizes].reverse())),
          key,
          length : 128,
        }));
        expect(decrypted).toEqual(plaintext);
      }
    });

    it('handles empty streams and piping encryptStream directly into decryptStream', async () => {
      const key = await AesCtr.generateKey({ length: 256 });
      const counter = new Uint8Array(16).fill(0x42);

      const emptyCiphertext = await collectStream(await AesCtr.encryptStream({
        counter,
        data   : streamFromChunks([]),
        key,
        length : 128,
      }));
      expect(emptyCiphertext).toEqual(new Uint8Array(0));

      const emptyPlaintext = await collectStream(await AesCtr.decryptStream({
        counter,
        data   : streamFromChunks([new Uint8Array(0)]),
        key,
        length : 128,
      }));
      expect(emptyPlaintext).toEqual(new Uint8Array(0));

      const payload = new Uint8Array(1000).map((_, i): number => i & 0xff);
      const encryptedStream = await AesCtr.encryptStream({
        counter,
        data   : streamFromChunks(splitIntoChunks(payload, [13, 29, 3, 64])),
        key,
        length : 128,
      });
      const decryptedStream = await AesCtr.decryptStream({
        counter,
        data   : encryptedStream,
        key,
        length : 128,
      });
      expect(await collectStream(decryptedStream)).toEqual(payload);
    });

    it('handles counter carry and wrap across block boundaries for 128-bit, 64-bit, and non-byte-aligned lengths', async () => {
      const key = await AesCtr.generateKey({ length: 256 });
      const plaintext = new Uint8Array(95).map((_, i): number => (i * 7 + 3) & 0xff);

      const cases: { counter: Uint8Array; length: number }[] = [
        // Carry from low byte to higher byte (0x...00fe -> 0x...0100)
        { counter: Convert.hex('0102030405060708090a0b0c0d0e00fe').toUint8Array(), length: 128 },
        // Full 128-bit wrap (0xff...ff -> 0x00...00)
        { counter: new Uint8Array(16).fill(0xff), length: 128 },
        // 64-bit counter wrap preserving 64-bit nonce prefix
        { counter: Convert.hex('aabbccddeeff0011fffffffffffffffe').toUint8Array(), length: 64 },
        // Non-byte-aligned 12-bit counter wrap preserving upper 116 nonce bits
        { counter: Convert.hex('11223344556677889900aabbccddaffe').toUint8Array(), length: 12 },
      ];

      for (const { counter, length } of cases) {
        const expected = await AesCtr.encrypt({ counter, data: plaintext, key, length });

        const streamedCiphertext = await collectStream(await AesCtr.encryptStream({
          counter,
          data: streamFromChunks(splitIntoChunks(plaintext, [5, 11, 17, 1, 16])),
          key,
          length,
        }));
        expect(streamedCiphertext).toEqual(expected);

        const streamedPlaintext = await collectStream(await AesCtr.decryptStream({
          counter,
          data: streamFromChunks(splitIntoChunks(streamedCiphertext, [9, 7, 19])),
          key,
          length,
        }));
        expect(streamedPlaintext).toEqual(plaintext);
      }
    });

    it('handles single-chunk small counter lengths (length = 1 and length = 2) and enforces 2^length block limits', async () => {
      const key = await AesCtr.generateKey({ length: 256 });

      // length = 1 permits at most 2 blocks (32 bytes), wrapping only the rightmost bit.
      const ctr1Start = Convert.hex('11223344556677889900aabbccddeeff').toUint8Array();
      const ctr1Wrap = Convert.hex('11223344556677889900aabbccddeefe').toUint8Array();
      const valid32 = new Uint8Array(32).map((_, i): number => (i * 11 + 5) & 0xff);
      const expected32 = new Uint8Array(32);
      expected32.set(await AesCtr.encrypt({ counter: ctr1Start, data: valid32.subarray(0, 16), key, length: 128 }), 0);
      expected32.set(await AesCtr.encrypt({ counter: ctr1Wrap, data: valid32.subarray(16, 32), key, length: 128 }), 16);

      const encrypted32 = await collectStream(await AesCtr.encryptStream({
        counter : ctr1Start,
        data    : streamFromChunks([valid32]),
        key,
        length  : 1,
      }));
      expect(encrypted32).toEqual(expected32);

      const decrypted32 = await collectStream(await AesCtr.decryptStream({
        counter : ctr1Start,
        data    : streamFromChunks([encrypted32]),
        key,
        length  : 1,
      }));
      expect(decrypted32).toEqual(valid32);

      // Single unaligned 25-byte chunk with length = 1 exercises the 1-block tail path.
      const valid25 = valid32.subarray(0, 25);
      const encrypted25 = await collectStream(await AesCtr.encryptStream({
        counter : ctr1Start,
        data    : streamFromChunks([valid25]),
        key,
        length  : 1,
      }));
      expect(encrypted25).toEqual(expected32.subarray(0, 25));

      const decrypted25 = await collectStream(await AesCtr.decryptStream({
        counter : ctr1Start,
        data    : streamFromChunks([encrypted25]),
        key,
        length  : 1,
      }));
      expect(decrypted25).toEqual(valid25);

      // 33 bytes requires 3 blocks -> exceeds 2^1 blocks on both encryptStream and decryptStream.
      const oversized33 = new Uint8Array(33).fill(0x55);
      await expect(collectStream(await AesCtr.encryptStream({
        counter : ctr1Start,
        data    : streamFromChunks([oversized33]),
        key,
        length  : 1,
      }))).rejects.toThrow('exceeds the maximum of 2 blocks');
      await expect(collectStream(await AesCtr.decryptStream({
        counter : ctr1Start,
        data    : streamFromChunks([oversized33]),
        key,
        length  : 1,
      }))).rejects.toThrow('exceeds the maximum of 2 blocks');

      // length = 2 permits at most 4 blocks (64 bytes), wrapping only the rightmost 2 bits.
      const ctr2Start = Convert.hex('aabbccddeeff00112233445566778803').toUint8Array();
      const valid64 = new Uint8Array(64).map((_, i): number => (i * 19 + 3) & 0xff);
      const expected64 = new Uint8Array(64);
      for (let block = 0; block < 4; block++) {
        const blockCounter = new Uint8Array(ctr2Start);
        blockCounter[15] = (ctr2Start[15] & 0xfc) | ((ctr2Start[15] + block) & 0x03);
        const start = block * 16;
        expected64.set(
          await AesCtr.encrypt({ counter: blockCounter, data: valid64.subarray(start, start + 16), key, length: 128 }),
          start,
        );
      }

      const encrypted64 = await collectStream(await AesCtr.encryptStream({
        counter : ctr2Start,
        data    : streamFromChunks([valid64]),
        key,
        length  : 2,
      }));
      expect(encrypted64).toEqual(expected64);

      const decrypted64 = await collectStream(await AesCtr.decryptStream({
        counter : ctr2Start,
        data    : streamFromChunks([encrypted64]),
        key,
        length  : 2,
      }));
      expect(decrypted64).toEqual(valid64);

      // 65 bytes requires 5 blocks -> exceeds 2^2 blocks on both encryptStream and decryptStream.
      const oversized65 = new Uint8Array(65).fill(0xaa);
      await expect(collectStream(await AesCtr.encryptStream({
        counter : ctr2Start,
        data    : streamFromChunks([oversized65]),
        key,
        length  : 2,
      }))).rejects.toThrow('exceeds the maximum of 4 blocks');
      await expect(collectStream(await AesCtr.decryptStream({
        counter : ctr2Start,
        data    : streamFromChunks([oversized65]),
        key,
        length  : 2,
      }))).rejects.toThrow('exceeds the maximum of 4 blocks');
    });

    it('applies downstream backpressure on a single large chunk and stops work on cancel', async () => {
      const key = await AesCtr.generateKey({ length: 256 });
      const counter = Convert.hex('00112233445566778899aabbccddeeff').toUint8Array();
      const largeChunk = new Uint8Array(4 * 1024 * 1024).map((_, i): number => i & 0xff); // 4 MiB = 64 x 64 KiB slices
      let cancelReason: unknown;
      let sent = false;

      const source = new ReadableStream<Uint8Array>({
        pull(controller): void {
          if (!sent) {
            sent = true;
            controller.enqueue(largeChunk);
          }
        },
        cancel(reason): void {
          cancelReason = reason;
        },
      });

      const encryptSpy = sinon.spy(globalThis.crypto.subtle, 'encrypt');
      try {
        const encrypted = await AesCtr.encryptStream({ counter, data: source, key, length: 128 });
        const reader = encrypted.getReader();

        const first = await reader.read();
        expect(first.done).toBe(false);
        expect(first.value!.byteLength).toBe(64 * 1024);

        // Pause while downstream is not reading: only the delivered slice plus at most 1 HWM slice
        // should be processed, not all 64 slices of the 4 MiB chunk.
        await new Promise<void>((resolve): void => { setTimeout(resolve, 25); });
        expect(encryptSpy.callCount).toBeLessThanOrEqual(2);

        const callsBeforeCancel = encryptSpy.callCount;
        await reader.cancel('backpressure-stop');
        expect(cancelReason).toBe('backpressure-stop');

        await new Promise<void>((resolve): void => { setTimeout(resolve, 25); });
        expect(encryptSpy.callCount).toBe(callsBeforeCancel);
      } finally {
        encryptSpy.restore();
      }
    });

    it('is unaffected if the caller mutates the counter buffer after stream creation', async () => {
      const key = await AesCtr.generateKey({ length: 256 });
      const originalCounter = Convert.hex('00112233445566778899aabbccddeeff').toUint8Array();
      const mutableCounter = new Uint8Array(originalCounter);
      const plaintext = new Uint8Array(64).map((_, i): number => i);

      const stream = await AesCtr.encryptStream({
        counter : mutableCounter,
        data    : streamFromChunks(splitIntoChunks(plaintext, [13, 51])),
        key,
        length  : 128,
      });
      mutableCounter.fill(0);

      const actual = await collectStream(stream);
      const expected = await AesCtr.encrypt({ counter: originalCounter, data: plaintext, key, length: 128 });
      expect(actual).toEqual(expected);
    });

    it('propagates cancellation cleanly to the upstream stream', async () => {
      const key = await AesCtr.generateKey({ length: 256 });
      const counter = new Uint8Array(16);
      let cancelReason: unknown;
      let pulls = 0;

      const source = new ReadableStream<Uint8Array>({
        pull(controller): void {
          pulls++;
          controller.enqueue(new Uint8Array(1024).fill(pulls & 0xff));
        },
        cancel(reason): void {
          cancelReason = reason;
        },
      });

      const decrypted = await AesCtr.decryptStream({ counter, data: source, key, length: 128 });
      const reader = decrypted.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(first.value!.byteLength).toBe(1024);

      await reader.cancel('consumer-stopped');
      expect(cancelReason).toBe('consumer-stopped');
      expect(pulls).toBeLessThan(10);
    });

    it('cancels cleanly during a pending read and propagates upstream errors', async () => {
      const key = await AesCtr.generateKey({ length: 256 });
      const counter = new Uint8Array(16);

      let stalledCanceled = false;
      const stalledSource = new ReadableStream<Uint8Array>({
        cancel(): void {
          stalledCanceled = true;
        },
      });
      const stalledStream = await AesCtr.decryptStream({ counter, data: stalledSource, key, length: 128 });
      const stalledReader = stalledStream.getReader();
      const pendingRead = stalledReader.read();
      await stalledReader.cancel('aborted');
      expect((await pendingRead).done).toBe(true);
      expect(stalledCanceled).toBe(true);

      const erroredSource = new ReadableStream<Uint8Array>({
        start(controller): void {
          controller.enqueue(new Uint8Array(16));
          controller.error(new Error('upstream read failure'));
        },
      });
      const failingStream = await AesCtr.encryptStream({ counter, data: erroredSource, key, length: 128 });
      await expect(collectStream(failingStream)).rejects.toThrow('upstream read failure');
    });

    it('flushes sub-block chunks immediately without waiting for stream close', async () => {
      const key = await AesCtr.generateKey({ length: 256 });
      const counter = Convert.hex('0102030405060708090a0b0c0d0e0f10').toUint8Array();
      const plaintext = new Uint8Array(32).map((_, i): number => i + 1);
      const ciphertext = await AesCtr.encrypt({ counter, data: plaintext, key, length: 128 });

      let sourceController!: ReadableStreamDefaultController<Uint8Array>;
      const liveSource = new ReadableStream<Uint8Array>({
        start(controller): void {
          sourceController = controller;
        },
      });

      const decrypted = await AesCtr.decryptStream({ counter, data: liveSource, key, length: 128 });
      const reader = decrypted.getReader();

      sourceController.enqueue(ciphertext.subarray(0, 7));
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(first.value).toEqual(plaintext.subarray(0, 7));

      sourceController.enqueue(ciphertext.subarray(7));
      sourceController.close();

      const rest: Uint8Array[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        rest.push(value);
      }
      const combined = new Uint8Array(rest.reduce((sum, chunk): number => sum + chunk.byteLength, 0));
      let offset = 0;
      for (const chunk of rest) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      expect(combined).toEqual(plaintext.subarray(7));
    });

    it('streams multi-MB payloads matching single-shot AesCtr.encrypt() and AesCtr.decrypt()', async () => {
      const key = await AesCtr.generateKey({ length: 256 });
      const counter = Convert.hex('fedcba98765432100123456789abcdef').toUint8Array();
      const totalBytes = 2 * 1024 * 1024 + 37; // 2 MiB + 37 bytes (non-block-aligned)
      const plaintext = new Uint8Array(totalBytes);
      for (let i = 0; i < totalBytes; i++) {
        plaintext[i] = (i * 131 + 7) & 0xff;
      }

      const expectedCiphertext = await AesCtr.encrypt({ counter, data: plaintext, key, length: 128 });

      // Mix a chunk larger than STREAM_SLICE_BYTES (150 KiB) with small unaligned chunks.
      const encrypted = await collectStream(await AesCtr.encryptStream({
        counter,
        data   : streamFromChunks(splitIntoChunks(plaintext, [150 * 1024 + 3, 17, 65536, 7])),
        key,
        length : 128,
      }));
      expect(encrypted).toEqual(expectedCiphertext);

      const decrypted = await collectStream(await AesCtr.decryptStream({
        counter,
        data   : streamFromChunks(splitIntoChunks(encrypted, [99991, 13, 131072])),
        key,
        length : 128,
      }));
      expect(decrypted).toEqual(plaintext);
    });

    it('validates counter and length parameters eagerly without locking the input stream', async () => {
      const key = await AesCtr.generateKey({ length: 256 });

      for (const counterLength of [8, 15, 17, 32]) {
        const input = streamFromChunks([new Uint8Array(16)]);
        await expect(
          AesCtr.encryptStream({ counter: new Uint8Array(counterLength), data: input, key, length: 128 })
        ).rejects.toThrow('counter must be 128 bits');
        expect(input.locked).toBe(false);
      }

      for (const length of [-1, 0, 1.5, 129, 256]) {
        const input = streamFromChunks([new Uint8Array(16)]);
        await expect(
          AesCtr.decryptStream({ counter: new Uint8Array(16), data: input, key, length })
        ).rejects.toThrow('must be in the range 1 to 128');
        expect(input.locked).toBe(false);
      }
    });
  });
});
