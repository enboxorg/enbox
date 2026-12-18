import type { ModuleDefinition } from '../../src/types/modules-types.js';
import { describe, expect, it } from 'bun:test';

import * as fc from 'fast-check';

import {
  authoredModuleDefinitionsEqual,
  getRoleAudienceContextId,
  getRoleContextPrefix,
  getRoleRecordIdentity,
  getTypeName,
  isCrossModuleRef,
  parseCrossModuleRef,
} from '../../src/utils/modules.js';

const numRuns = Number(process.env.FAST_CHECK_NUM_RUNS) || 100;

describe('Module utility functions — fuzz', () => {

  describe('parseCrossModuleRef / isCrossModuleRef consistency', () => {
    it('should agree on whether a string is a cross-module reference', async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.string({ minLength: 0, maxLength: 50 }),
          (ref) => {
            const parsed = parseCrossModuleRef(ref);
            const isCross = isCrossModuleRef(ref);
            expect(isCross).toBe(parsed !== undefined);
          }
        ),
        { numRuns }
      );
    });
  });

  describe('parseCrossModuleRef — roundtrip reconstruction', () => {
    it('should reconstruct the original string from alias + colon + modulePath', async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.string({ minLength: 0, maxLength: 20 }).filter((s) => !s.includes(':')),
          fc.string({ minLength: 0, maxLength: 20 }),
          (alias, path) => {
            const input = `${alias}:${path}`;
            const parsed = parseCrossModuleRef(input);
            expect(parsed).toBeDefined();
            expect(`${parsed!.alias}:${parsed!.modulePath}`).toBe(input);
          }
        ),
        { numRuns }
      );
    });
  });

  describe('isCrossModuleRef — strings without colon are never cross-module', () => {
    it('should return false for strings without a colon', async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.string({ minLength: 0, maxLength: 30 }).filter((s) => !s.includes(':')),
          (ref) => {
            expect(isCrossModuleRef(ref)).toBe(false);
          }
        ),
        { numRuns }
      );
    });
  });

  describe('getTypeName — last segment of module path', () => {
    it('should return the last segment after splitting on /', async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(
            fc.string({ minLength: 1, maxLength: 10 }).filter((s) => !s.includes('/')),
            { minLength: 1, maxLength: 5 },
          ),
          (segments) => {
            const path = segments.join('/');
            expect(getTypeName(path)).toBe(segments[segments.length - 1]);
          }
        ),
        { numRuns }
      );
    });
  });

  describe('getRoleAudienceContextId', () => {
    it('should return an empty context id for a root role path', () => {
      expect(getRoleAudienceContextId({ parentPhysicalDepth: 0 })).toBe('');
      expect(getRoleAudienceContextId({ parentPhysicalDepth: 0 }, 'thread/message')).toBe('');
    });

    it('should return the ancestor context prefix at the role parent depth', () => {
      expect(getRoleAudienceContextId({ parentPhysicalDepth: 1 }, 'thread-record/message-record')).toBe('thread-record');
      expect(getRoleAudienceContextId({ parentPhysicalDepth: 2 }, 'thread-record/message-record/reply-record')).toBe('thread-record/message-record');
    });

    it('should return undefined when a nested role path has no covering context id', () => {
      expect(getRoleAudienceContextId({ parentPhysicalDepth: 1 })).toBeUndefined();
      expect(getRoleAudienceContextId({ parentPhysicalDepth: 2 }, 'thread-record')).toBeUndefined();
    });
  });

  describe('getRoleContextPrefix', () => {
    it('should return undefined for a root role path', () => {
      expect(getRoleContextPrefix({ parentPhysicalDepth: 0 })).toBeUndefined();
      expect(getRoleContextPrefix({ parentPhysicalDepth: 0 }, 'thread/message')).toBeUndefined();
    });

    it('should return the ancestor context prefix at the role parent depth', () => {
      expect(getRoleContextPrefix({ parentPhysicalDepth: 1 }, 'thread-record/message-record')).toBe('thread-record');
      expect(getRoleContextPrefix({ parentPhysicalDepth: 2 }, 'thread-record/message-record/reply-record')).toBe('thread-record/message-record');
    });

    it('should return undefined when a nested role path has no covering context id', () => {
      expect(getRoleContextPrefix({ parentPhysicalDepth: 1 })).toBeUndefined();
      expect(getRoleContextPrefix({ parentPhysicalDepth: 2 }, 'thread-record')).toBeUndefined();
    });
  });

  describe('getRoleRecordIdentity', () => {
    it('normalizes root and nested role contexts into stable keys', () => {
      const rootFromRecord = getRoleRecordIdentity({
        contextId : 'role-record',
        role      : { owningModuleUri: 'https://example.com/forum', owningModulePath: 'admin', parentPhysicalDepth: 0 },
        recipient : 'did:example:alice',
      });
      const rootFromContent = getRoleRecordIdentity({
        contextId : 'thread/message',
        role      : { owningModuleUri: 'https://example.com/forum', owningModulePath: 'admin', parentPhysicalDepth: 0 },
        recipient : 'did:example:alice',
      });
      const nestedFromRole = getRoleRecordIdentity({
        contextId : 'thread/role-record',
        role      : { owningModuleUri: 'https://example.com/forum', owningModulePath: 'thread/participant', parentPhysicalDepth: 1 },
        recipient : 'did:example:alice',
      });
      const nestedFromContent = getRoleRecordIdentity({
        contextId : 'thread/role-record/message',
        role      : { owningModuleUri: 'https://example.com/forum', owningModulePath: 'thread/participant', parentPhysicalDepth: 1 },
        recipient : 'did:example:alice',
      });

      expect(rootFromRecord.contextIdPrefix).toBeUndefined();
      expect(rootFromRecord.key).toBe(rootFromContent.key);
      expect(nestedFromRole.contextIdPrefix).toBe('thread');
      expect(nestedFromRole.key).toBe(nestedFromContent.key);
    });
  });

  describe('module definition policy equality', () => {
    it('ignores injected encryption metadata without mutating the definition', () => {
      const authored: ModuleDefinition = {
        module    : 'https://example.com/module',
        published : true,
        structure : { note: {} },
        types     : { note: {} },
      };
      const installed = structuredClone(authored);
      installed.structure.note.$keyAgreement = {
        publicKeyJwk: { crv: 'X25519', kty: 'OKP', x: 'key' },
      };

      expect(authoredModuleDefinitionsEqual(authored, installed)).toBe(true);
      expect(installed.structure.note.$keyAgreement).toBeDefined();
    });
  });
});
