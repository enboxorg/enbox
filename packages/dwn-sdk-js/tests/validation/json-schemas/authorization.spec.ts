import { describe, expect, it } from 'bun:test';

import { DwnErrorCode } from '../../../src/core/dwn-error.js';
import { TestDataGenerator } from '../../utils/test-data-generator.js';
import { validateJsonSchema } from '../../../src/schema-validator.js';

describe('Authorization and GeneralJws schema validation', () => {
  it('should require `signature` on Authorization, AuthorizationDelegatedGrant, and AuthorizationOwner', () => {
    for (const schemaName of ['Authorization', 'AuthorizationDelegatedGrant', 'AuthorizationOwner']) {
      expect(() => validateJsonSchema(schemaName, {})).toThrow(DwnErrorCode.SchemaValidatorFailure);
      expect(() => validateJsonSchema(schemaName, { signature: {} })).toThrow(DwnErrorCode.SchemaValidatorFailure);
    }
  });

  it('should independently require `payload`, `signatures`, and item `protected` and `signature` on GeneralJws', () => {
    const validEntry = { protected: 'abc', signature: 'def' };
    const invalidCases = [
      { signatures: [validEntry] },
      { payload: 'abc' },
      { payload: 'abc', signatures: [] },
      { payload: 'abc', signatures: [{ protected: 'abc' }] },
      { payload: 'abc', signatures: [{ signature: 'def' }] },
    ];

    for (const invalidJws of invalidCases) {
      expect(() => validateJsonSchema('GeneralJws', invalidJws)).toThrow(DwnErrorCode.SchemaValidatorFailure);
    }
  });

  it('should allow RFC 7515 unprotected `header` on GeneralJws signature entries', () => {
    const jwsWithUnprotectedHeader = {
      payload    : 'abc',
      signatures : [{ protected: 'abc', signature: 'def', header: { cty: 'application/json' } }],
    };

    expect(() => validateJsonSchema('GeneralJws', jwsWithUnprotectedHeader)).not.toThrow();
  });

  it('should require `ownerSignature` when `ownerDelegatedGrant` is present on AuthorizationOwner', async () => {
    const alice = await TestDataGenerator.generatePersona();
    const bob = await TestDataGenerator.generatePersona();
    const { dataEncodedMessage: grant } = await TestDataGenerator.generateGrantCreate({
      author    : alice,
      grantedTo : bob,
      delegated : true,
    });

    expect(() => validateJsonSchema('AuthorizationOwner', {
      signature           : TestDataGenerator.generateAuthorizationSignature(),
      ownerDelegatedGrant : grant,
    })).toThrow(DwnErrorCode.SchemaValidatorFailure);

    expect(() => validateJsonSchema('AuthorizationOwner', {
      signature      : TestDataGenerator.generateAuthorizationSignature(),
      ownerSignature : TestDataGenerator.generateAuthorizationSignature(),
    })).not.toThrow();
  });
});
