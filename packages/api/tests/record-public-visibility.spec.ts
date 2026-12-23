import type { RecordsWriteMessage } from '@enbox/dwn-sdk-js';

import { describe, expect, it } from 'bun:test';

import { CONTEXT_DERIVATION_SCHEME, DwnInterfaceName, DwnMethodName } from '@enbox/dwn-sdk-js';

import {
  computeEffectivePublicVisibility,
  EMPTY_PUBLISHED_ANCESTORS,
  filterCoveringPublishedAncestors,
} from '../src/record-public-visibility.js';

function makeAncestor(overrides: {
  recordId: string;
  contextId?: string;
  module?: string;
  modulePath?: string;
  published?: boolean;
  keyId?: string;
  publicKeyId?: string;
  includeContextKey?: boolean;
  includePublicKeys?: boolean;
  emptyPublicKeys?: boolean;
}): RecordsWriteMessage {
  const keyId = overrides.keyId ?? `key-${overrides.recordId}`;
  const includeContextKey = overrides.includeContextKey ?? true;
  const includePublicKeys = overrides.includePublicKeys ?? true;
  return {
    recordId      : overrides.recordId,
    contextId     : overrides.contextId as string,
    authorization : { signature: { payload: '', signatures: [] } } as unknown as RecordsWriteMessage['authorization'],
    descriptor    : {
      interface        : DwnInterfaceName.Records,
      method           : DwnMethodName.Write,
      module           : overrides.module ?? 'https://example.com/mod',
      modulePath       : overrides.modulePath ?? 'page',
      dataFormat       : 'text/plain',
      dataCid          : `cid-${overrides.recordId}`,
      dataSize         : 10,
      dateCreated      : '2026-01-01T00:00:00.000000Z',
      messageTimestamp : '2026-01-01T00:00:00.000000Z',
      published        : overrides.published ?? true,
    },
    encryption: {
      algorithm            : 'A256CTR' as any,
      initializationVector : 'iv',
      keyEncryption        : [],
      ...(includeContextKey ? {
        contextKey: {
          keyId,
          publicKeyJwk     : { kty: 'OKP', crv: 'X25519', x: 'x' },
          sealedPrivateKey : {
            algorithm          : 'X25519-HKDF-SHA256+A256KW' as any,
            derivationScheme   : 'contextSeal',
            encryptedKey       : 'enc',
            ephemeralPublicKey : { kty: 'OKP', crv: 'X25519', x: 'e' },
            keyId              : 'seal-key',
          },
        },
      } : {}),
      ...(includePublicKeys ? {
        publicKeys: overrides.emptyPublicKeys ? [] : [{
          keyId         : overrides.publicKeyId ?? keyId,
          privateKeyJwk : { kty: 'OKP', crv: 'X25519', x: 'x', d: 'd' },
        }],
      } : {}),
    },
  };
}

function makeEncryptedRecord(params: {
  recordId: string;
  contextId?: string;
  contextWraps: Array<{
    derivationScheme?: string;
    module: string;
    contextPath: string;
    contextId: string;
    keyId: string;
  }>;
  published?: boolean;
}): RecordsWriteMessage {
  return {
    recordId      : params.recordId,
    contextId     : params.contextId as string,
    authorization : { signature: { payload: '', signatures: [] } } as unknown as RecordsWriteMessage['authorization'],
    descriptor    : {
      interface        : DwnInterfaceName.Records,
      method           : DwnMethodName.Write,
      module           : 'https://example.com/mod',
      modulePath       : 'page/delta',
      dataFormat       : 'text/plain',
      dataCid          : `cid-${params.recordId}`,
      dataSize         : 10,
      dateCreated      : '2026-01-01T00:00:00.000000Z',
      messageTimestamp : '2026-01-01T00:00:00.000000Z',
      ...(params.published === undefined ? {} : { published: params.published }),
    },
    encryption: {
      algorithm            : 'A256CTR' as any,
      initializationVector : 'iv',
      keyEncryption        : params.contextWraps.map((wrap) => ({
        algorithm          : 'X25519-HKDF-SHA256+A256KW' as any,
        derivationScheme   : (wrap.derivationScheme ?? CONTEXT_DERIVATION_SCHEME) as any,
        encryptedKey       : 'enc',
        ephemeralPublicKey : { kty: 'OKP', crv: 'X25519', x: 'e' },
        module             : wrap.module,
        contextPath        : wrap.contextPath,
        contextId          : wrap.contextId,
        keyId              : wrap.keyId,
      })),
    },
  };
}

describe('record-public-visibility', () => {
  describe('filterCoveringPublishedAncestors()', () => {
    it('should distinguish unevaluated ancestry from evaluated empty and invalid inputs', () => {
      const ancestor = makeAncestor({ recordId: 'page-a', contextId: 'page-a' });
      const child = makeEncryptedRecord({
        recordId     : 'child-1',
        contextId    : 'page-a/child-1',
        contextWraps : [{
          module      : 'https://example.com/mod',
          contextPath : 'page',
          contextId   : 'page-a',
          keyId       : 'key-page-a',
        }],
      });

      expect(filterCoveringPublishedAncestors(child, undefined)).toBeUndefined();
      expect(filterCoveringPublishedAncestors(child, [])).toBe(EMPTY_PUBLISHED_ANCESTORS);
      expect(filterCoveringPublishedAncestors(undefined, [ancestor])).toBe(EMPTY_PUBLISHED_ANCESTORS);
      expect(filterCoveringPublishedAncestors({ contextId: undefined as any, encryption: child.encryption }, [ancestor]))
        .toBe(EMPTY_PUBLISHED_ANCESTORS);
      expect(filterCoveringPublishedAncestors({ contextId: '', encryption: child.encryption }, [ancestor]))
        .toBe(EMPTY_PUBLISHED_ANCESTORS);
      expect(filterCoveringPublishedAncestors({ contextId: 'page-a/plain', encryption: undefined }, [ancestor]))
        .toBe(EMPTY_PUBLISHED_ANCESTORS);
    });

    it('should filter strictly by / prefix, published state, key integrity, and 4-tuple context wrap match', () => {
      const validA = makeAncestor({ recordId: 'page-a', contextId: 'page-a', keyId: 'key-a' });
      const otherB = makeAncestor({ recordId: 'page-b', contextId: 'page-b', keyId: 'key-b' });
      const prefixTrap = makeAncestor({ recordId: 'page', contextId: 'page', keyId: 'key-trap' });
      const undefCtx = makeAncestor({ recordId: 'undef-ctx', contextId: undefined, keyId: 'key-a' });
      const emptyCtx = makeAncestor({ recordId: 'empty-ctx', contextId: '', keyId: 'key-a' });
      const unpublished = makeAncestor({ recordId: 'unpub', contextId: 'page-a', published: false, keyId: 'key-a' });
      const noContextKey = makeAncestor({ recordId: 'no-ck', contextId: 'page-a', includeContextKey: false });
      const noPublicKeys = makeAncestor({ recordId: 'no-pk', contextId: 'page-a', includePublicKeys: false, keyId: 'key-a' });
      const emptyPublicKeys = makeAncestor({ recordId: 'empty-pk', contextId: 'page-a', emptyPublicKeys: true, keyId: 'key-a' });
      const badPublicKeyId = makeAncestor({ recordId: 'bad-pk', contextId: 'page-a', keyId: 'key-a', publicKeyId: 'wrong' });
      const wrongModule = makeAncestor({ recordId: 'wrong-mod', contextId: 'page-a', module: 'https://other.example', keyId: 'key-a' });
      const wrongPath = makeAncestor({ recordId: 'wrong-path', contextId: 'page-a', modulePath: 'other', keyId: 'key-a' });

      const child = makeEncryptedRecord({
        recordId     : 'child-a',
        contextId    : 'page-a/child-a',
        contextWraps : [
          { derivationScheme: 'modulePath', module: 'https://example.com/mod', contextPath: 'page', contextId: 'page-a', keyId: 'key-a' },
          { module: 'https://example.com/mod', contextPath: 'page', contextId: 'page-a', keyId: 'key-a' },
          { module: 'https://example.com/mod', contextPath: 'page', contextId: 'page', keyId: 'key-trap' },
        ],
      });

      const candidates = [
        validA,
        validA, // duplicate
        otherB,
        prefixTrap,
        undefCtx,
        emptyCtx,
        unpublished,
        noContextKey,
        noPublicKeys,
        emptyPublicKeys,
        badPublicKeyId,
        wrongModule,
        wrongPath,
      ];

      const covered = filterCoveringPublishedAncestors(child, candidates)!;
      expect(covered.map((entry) => entry.recordId)).toEqual(['page-a']);
      expect(Object.isFrozen(covered)).toBe(true);

      const wrongKeyChild = makeEncryptedRecord({
        recordId     : 'child-wrong-key',
        contextId    : 'page-a/child-wrong-key',
        contextWraps : [{ module: 'https://example.com/mod', contextPath: 'page', contextId: 'page-a', keyId: 'other-key' }],
      });
      const wrongCtxChild = makeEncryptedRecord({
        recordId     : 'child-wrong-ctx',
        contextId    : 'page-a/sub/child',
        contextWraps : [{ module: 'https://example.com/mod', contextPath: 'page', contextId: 'page-a/sub', keyId: 'key-a' }],
      });
      const noWrapsChild = makeEncryptedRecord({
        recordId     : 'child-no-wraps',
        contextId    : 'page-a/private',
        contextWraps : [],
      });

      expect(filterCoveringPublishedAncestors(wrongKeyChild, candidates)).toEqual([]);
      expect(filterCoveringPublishedAncestors(wrongCtxChild, [validA])).toEqual([]);
      expect(filterCoveringPublishedAncestors(noWrapsChild, candidates)).toEqual([]);
    });
  });

  describe('computeEffectivePublicVisibility()', () => {
    it('should evaluate every visibility branch accurately', () => {
      const ancestor = makeAncestor({ recordId: 'page-a', contextId: 'page-a', keyId: 'key-a' });
      const inheritingChild = makeEncryptedRecord({
        recordId     : 'child-a',
        contextId    : 'page-a/child-a',
        contextWraps : [{ module: 'https://example.com/mod', contextPath: 'page', contextId: 'page-a', keyId: 'key-a' }],
      });
      const selfOnlyRoot = makeEncryptedRecord({
        recordId     : 'page-a',
        contextId    : 'page-a',
        contextWraps : [{ module: 'https://example.com/mod', contextPath: 'page', contextId: 'page-a', keyId: 'key-a' }],
      });
      const emptyWrapCtx = makeEncryptedRecord({
        recordId     : 'empty-wrap',
        contextId    : 'page-a/child',
        contextWraps : [{ module: 'https://example.com/mod', contextPath: 'page', contextId: '', keyId: 'key-a' }],
      });

      expect(computeEffectivePublicVisibility({
        deleted            : true,
        published          : true,
        contextId          : 'page-a/child-a',
        encryption         : inheritingChild.encryption,
        publishedAncestors : [ancestor],
      })).toBe('private');

      expect(computeEffectivePublicVisibility({
        published          : true,
        contextId          : 'page-a/child-a',
        encryption         : inheritingChild.encryption,
        publishedAncestors : [ancestor],
      })).toBe('direct');

      expect(computeEffectivePublicVisibility({
        published          : false,
        contextId          : 'page-a/child-a',
        encryption         : inheritingChild.encryption,
        publishedAncestors : [ancestor],
      })).toBe('inherited');

      expect(computeEffectivePublicVisibility({
        published          : false,
        contextId          : 'page-a/child-a',
        encryption         : inheritingChild.encryption,
        publishedAncestors : [],
      })).toBe('private');

      expect(computeEffectivePublicVisibility({
        published          : false,
        contextId          : 'page-a/child-a',
        encryption         : inheritingChild.encryption,
        publishedAncestors : undefined,
      })).toBe('unknown');

      expect(computeEffectivePublicVisibility({
        published          : false,
        contextId          : 'page-a',
        encryption         : selfOnlyRoot.encryption,
        publishedAncestors : undefined,
      })).toBe('private');

      expect(computeEffectivePublicVisibility({
        published          : false,
        contextId          : 'page-a/child',
        encryption         : emptyWrapCtx.encryption,
        publishedAncestors : undefined,
      })).toBe('private');

      expect(computeEffectivePublicVisibility({
        published          : false,
        contextId          : 'page-a/plain',
        encryption         : undefined,
        publishedAncestors : undefined,
      })).toBe('private');

      expect(computeEffectivePublicVisibility({
        published          : false,
        contextId          : '',
        encryption         : inheritingChild.encryption,
        publishedAncestors : undefined,
      })).toBe('private');

      expect(computeEffectivePublicVisibility({
        published          : false,
        contextId          : undefined,
        encryption         : inheritingChild.encryption,
        publishedAncestors : undefined,
      })).toBe('private');
    });
  });
});
