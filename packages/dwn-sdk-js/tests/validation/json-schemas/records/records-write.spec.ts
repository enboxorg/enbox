import { Message } from '../../../../src/core/message.js';
import { TestDataGenerator } from '../../../utils/test-data-generator.js';
import { describe, expect, it } from 'bun:test';
import { ENCRYPTION_CONTROL_AUDIENCE_PATH, ENCRYPTION_CONTROL_DELIVERY_PATH, ENCRYPTION_CONTROL_ROOT_PATH } from '../../../../src/core/constants.js';

describe('RecordsWrite schema definition', () => {
  it('should allow descriptor with only required properties', async () => {
    const validMessage = {
      recordId   : 'anyRecordId',
      contextId  : 'anyContextId',
      descriptor : {
        interface        : 'Records',
        method           : 'Write',
        module           : 'http://example.com/module',
        modulePath       : 'foo',
        dataCid          : 'anyCid',
        dataFormat       : 'application/json',
        dataSize         : 123,
        dateCreated      : '2022-12-19T10:20:30.123456Z',
        messageTimestamp : '2022-12-19T10:20:30.123456Z',
      },
      authorization: TestDataGenerator.generateAuthorization()
    };
    expect(() => Message.validateJsonSchema(validMessage)).not.toThrow();
  });

  it('should throw if `recordId` is missing', async () => {
    const message = {
      contextId  : 'anyContextId',
      descriptor : {
        interface        : 'Records',
        method           : 'Write',
        module           : 'http://example.com/module',
        modulePath       : 'foo',
        dataCid          : 'anyCid',
        dataFormat       : 'application/json',
        dataSize         : 123,
        dateCreated      : '2022-12-19T10:20:30.123456Z',
        messageTimestamp : '2022-12-19T10:20:30.123456Z'
      },
      authorization: TestDataGenerator.generateAuthorization()
    };

    expect(() => {
      Message.validateJsonSchema(message);
    }).toThrow('must have required property \'recordId\'');
  });

  it('should throw if `authorization` is missing', () => {
    const invalidMessage = {
      recordId   : 'anyRecordId',
      contextId  : 'anyContextId',
      descriptor : {
        interface        : 'Records',
        method           : 'Write',
        module           : 'http://example.com/module',
        modulePath       : 'foo',
        dataCid          : 'anyCid',
        dataFormat       : 'application/json',
        dataSize         : 123,
        dateCreated      : '2022-12-19T10:20:30.123456Z',
        messageTimestamp : '2022-12-19T10:20:30.123456Z'
      }
    };

    expect(() => {
      Message.validateJsonSchema(invalidMessage);
    }).toThrow('must have required property \'authorization\'');
  });

  it('should throw if unknown property is given in message', () => {
    const invalidMessage = {
      recordId   : 'anyRecordId',
      contextId  : 'anyContextId',
      descriptor : {
        interface        : 'Records',
        method           : 'Write',
        module           : 'http://example.com/module',
        modulePath       : 'foo',
        dataCid          : 'anyCid',
        dataFormat       : 'application/json',
        dataSize         : 123,
        dateCreated      : '2022-12-19T10:20:30.123456Z',
        messageTimestamp : '2022-12-19T10:20:30.123456Z'
      },
      authorization   : TestDataGenerator.generateAuthorization(),
      unknownProperty : 'unknownProperty' // unknown property
    };

    expect(() => {
      Message.validateJsonSchema(invalidMessage);
    }).toThrow('unevaluated properties: RecordsWrite: unknownProperty');
  });

  it('should throw if unknown property is given in the `descriptor`', () => {
    const invalidMessage = {
      recordId   : 'anyRecordId',
      contextId  : 'anyContextId',
      descriptor : {
        interface        : 'Records',
        method           : 'Write',
        module           : 'http://example.com/module',
        modulePath       : 'foo',
        dataCid          : 'anyCid',
        dataFormat       : 'application/json',
        dataSize         : 123,
        dateCreated      : '2022-12-19T10:20:30.123456Z',
        messageTimestamp : '2022-12-19T10:20:30.123456Z',
        unknownProperty  : 'unknownProperty' // unknown property
      },
      authorization: TestDataGenerator.generateAuthorization()
    };

    expect(() => {
      Message.validateJsonSchema(invalidMessage);
    }).toThrow('must NOT have additional properties');
  });

  it('should pass if `module` exists and its related properties are all present', () => {
    const validMessage = {
      recordId   : 'anyRecordId',
      contextId  : 'someContext', // must exist because `module` exists
      descriptor : {
        interface        : 'Records',
        method           : 'Write',
        module           : 'someModuleId',
        modulePath       : 'foo/bar', // must exist because `module` exists
        schema           : 'http://foo.bar/schema', // must exist because `module` exists
        dataCid          : 'anyCid',
        dataFormat       : 'application/json',
        dataSize         : 123,
        dateCreated      : '2022-12-19T10:20:30.123456Z',
        messageTimestamp : '2022-12-19T10:20:30.123456Z'
      },
      authorization: TestDataGenerator.generateAuthorization()
    };

    expect(() => Message.validateJsonSchema(validMessage)).not.toThrow();
  });

  it('should throw if `modulePath` contains invalid characters', () => {
    const invalidMessage = {
      recordId   : 'anyRecordId',
      contextId  : 'someContext',
      descriptor : {
        interface        : 'Records',
        method           : 'Write',
        module           : 'http://foo.bar',
        modulePath       : 'invalid:path', // `:` is not a valid char in `modulePath`
        schema           : 'http://foo.bar/schema',
        dataCid          : 'anyCid',
        dataFormat       : 'application/json',
        dataSize         : 123,
        dateCreated      : '2022-12-19T10:20:30.123456Z',
        messageTimestamp : '2022-12-19T10:20:30.123456Z'
      },
      authorization: TestDataGenerator.generateAuthorization()
    };

    expect(() => {
      Message.validateJsonSchema(invalidMessage);
    }).toThrow('modulePath: must match pattern');
  });

  it('should allow exact reserved encryption control module paths', () => {
    for (const modulePath of [ENCRYPTION_CONTROL_AUDIENCE_PATH, ENCRYPTION_CONTROL_DELIVERY_PATH]) {
      const message = {
        recordId   : 'anyRecordId',
        contextId  : 'someContext',
        descriptor : {
          interface        : 'Records',
          method           : 'Write',
          module           : 'http://foo.bar',
          modulePath,
          schema           : 'http://foo.bar/schema',
          dataCid          : 'anyCid',
          dataFormat       : 'application/json',
          dataSize         : 123,
          dateCreated      : '2022-12-19T10:20:30.123456Z',
          messageTimestamp : '2022-12-19T10:20:30.123456Z'
        },
        authorization: TestDataGenerator.generateAuthorization()
      };

      expect(() => Message.validateJsonSchema(message)).not.toThrow();
    }
  });

  it('should reject root-only and lookalike encryption control module paths', () => {
    for (const modulePath of [ENCRYPTION_CONTROL_ROOT_PATH, '$encryptionx/audience', '$encryption/audience/child']) {
      const message = {
        recordId   : 'anyRecordId',
        contextId  : 'someContext',
        descriptor : {
          interface        : 'Records',
          method           : 'Write',
          module           : 'http://foo.bar',
          modulePath,
          schema           : 'http://foo.bar/schema',
          dataCid          : 'anyCid',
          dataFormat       : 'application/json',
          dataSize         : 123,
          dateCreated      : '2022-12-19T10:20:30.123456Z',
          messageTimestamp : '2022-12-19T10:20:30.123456Z'
        },
        authorization: TestDataGenerator.generateAuthorization()
      };

      expect(() => Message.validateJsonSchema(message)).toThrow('modulePath: must match pattern');
    }
  });

  it('should throw if `contextId` is malformed', () => {
    const validMessage = {
      recordId   : 'anyRecordId',
      contextId  : 'invalid:path', // `:` is not a valid char in `contextId`
      descriptor : {
        interface        : 'Records',
        method           : 'Write',
        module           : 'http://foo.bar',
        modulePath       : 'A/B/C',
        schema           : 'http://foo.bar/schema',
        dataCid          : 'anyCid',
        dataFormat       : 'application/json',
        dataSize         : 123,
        dateCreated      : '2022-12-19T10:20:30.123456Z',
        messageTimestamp : '2022-12-19T10:20:30.123456Z'
      },
      authorization: TestDataGenerator.generateAuthorization()
    };

    // Ajv's runtime and precompiled validators serialize the escaped `/`
    // differently. Pin the validation keyword rather than its formatter.
    const expectedErrorMessage = 'contextId: must match pattern';

    const invalidMessage1 = { ...validMessage };
    invalidMessage1.contextId = 'invalid:path', // `:` is not a valid char in `contextId`
    expect(() => {
      Message.validateJsonSchema(invalidMessage1);
    }).toThrow(expectedErrorMessage);

    const invalidMessage2 = { ...validMessage };
    invalidMessage2.contextId = '/invalid/context'; // not allowed to start with `/`
    expect(() => {
      Message.validateJsonSchema(invalidMessage2);
    }).toThrow(expectedErrorMessage);

    const invalidMessage3 = { ...validMessage };
    invalidMessage3.contextId = 'invalid/context/'; // not allowed to end with `/`
    expect(() => {
      Message.validateJsonSchema(invalidMessage3);
    }).toThrow(expectedErrorMessage);
  });

  it('should throw if `contextId` is missing', () => {
    const invalidMessage = {
      recordId   : 'anyRecordId',
      descriptor : {
        interface        : 'Records',
        method           : 'Write',
        module           : 'http://example.com/module',
        modulePath       : 'foo',
        dataCid          : 'anyCid',
        dataFormat       : 'application/json',
        dataSize         : 123,
        dateCreated      : '2022-12-19T10:20:30.123456Z',
        messageTimestamp : '2022-12-19T10:20:30.123456Z'
      },
      authorization: TestDataGenerator.generateAuthorization()
    };

    expect(() => {
      Message.validateJsonSchema(invalidMessage);
    }).toThrow('must have required property \'contextId\'');
  });

  it('should throw if `contextId` is defined but `module` is missing', () => {
    const invalidMessage = {
      recordId   : 'anyRecordId',
      contextId  : 'invalid', // must have `module` to exist
      descriptor : {
        interface        : 'Records',
        method           : 'Write',
        dataCid          : 'anyCid',
        dataFormat       : 'application/json',
        dataSize         : 123,
        dateCreated      : '2022-12-19T10:20:30.123456Z',
        messageTimestamp : '2022-12-19T10:20:30.123456Z'
      },
      authorization: TestDataGenerator.generateAuthorization()
    };

    expect(() => {
      Message.validateJsonSchema(invalidMessage);
    }).toThrow('must have required property \'module\'');
  });

  it('should throw if `module` is defined but `contextId` is missing', () => {
    const invalidMessage = {
      recordId   : 'anyRecordId',
      descriptor : {
        interface        : 'Records',
        method           : 'Write',
        module           : 'invalid',
        modulePath       : 'foo',
        dataCid          : 'anyCid',
        dataFormat       : 'application/json',
        dataSize         : 123,
        dateCreated      : '2022-12-19T10:20:30.123456Z',
        messageTimestamp : '2022-12-19T10:20:30.123456Z'
      },
      authorization: TestDataGenerator.generateAuthorization()
    };

    expect(() => {
      Message.validateJsonSchema(invalidMessage);
    }).toThrow('must have required property \'contextId\'');
  });

  it('#434 - should throw if `module` is missing from descriptor', () => {
    const invalidMessage = {
      recordId   : 'anyRecordId',
      contextId  : 'anyContextId',
      descriptor : {
        interface        : 'Records',
        method           : 'Write',
        // module     : 'http://foo.bar', // intentionally missing
        modulePath       : 'foo/bar',
        parentId         : 'anyParentId',
        dataCid          : 'anyCid',
        dataFormat       : 'application/json',
        dataSize         : 123,
        dateCreated      : '2022-12-19T10:20:30.123456Z',
        messageTimestamp : '2022-12-19T10:20:30.123456Z'
      },
      authorization: TestDataGenerator.generateAuthorization()
    };

    expect(() => {
      Message.validateJsonSchema(invalidMessage);
    }).toThrow('descriptor: must have required property \'module\'');
  });

  it('should throw if `module` is defined but `modulePath` is missing', () => {
    const invalidMessage = {
      recordId   : 'anyRecordId',
      contextId  : 'anyContextId', // required by module-based message
      descriptor : {
        interface        : 'Records',
        method           : 'Write',
        module           : 'http://foo.bar',
        // modulePath : 'foo/bar', // intentionally missing
        dataCid          : 'anyCid',
        dataFormat       : 'application/json',
        dataSize         : 123,
        dateCreated      : '2022-12-19T10:20:30.123456Z',
        messageTimestamp : '2022-12-19T10:20:30.123456Z'
      },
      authorization: TestDataGenerator.generateAuthorization()
    };

    expect(() => {
      Message.validateJsonSchema(invalidMessage);
    }).toThrow('descriptor: must have required property \'modulePath\'');
  });

  it('should throw if `modulePath` is defined but `module` is missing', () => {
    const invalidMessage = {
      recordId   : 'anyRecordId',
      contextId  : 'anyContextId',
      descriptor : {
        interface        : 'Records',
        method           : 'Write',
        // module     : 'http://foo.bar', // intentionally missing
        modulePath       : 'foo/bar',
        dataCid          : 'anyCid',
        dataFormat       : 'application/json',
        dataSize         : 123,
        dateCreated      : '2022-12-19T10:20:30.123456Z',
        messageTimestamp : '2022-12-19T10:20:30.123456Z'
      },
      authorization: TestDataGenerator.generateAuthorization()
    };

    expect(() => {
      Message.validateJsonSchema(invalidMessage);
    }).toThrow('descriptor: must have required property \'module\'');
  });

  it('should throw if `module` is undefined but `recipient` is defined', () => {
    const invalidMessage = {
      recordId   : 'anyRecordId',
      contextId  : 'anyContextId',
      descriptor : {
        interface        : 'Records',
        method           : 'Write',
        // module     : 'http://foo.bar', // intentionally missing
        recipient        : 'did:example:anyone',
        // modulePath : 'foo/bar', // intentionally missing
        schema           : 'http://foo.bar/schema',
        dataCid          : 'anyCid',
        dataFormat       : 'application/json',
        dataSize         : 123,
        dateCreated      : '2022-12-19T10:20:30.123456Z',
        messageTimestamp : '2022-12-19T10:20:30.123456Z'
      },
      authorization: TestDataGenerator.generateAuthorization()
    };

    expect(() => {
      Message.validateJsonSchema(invalidMessage);
    }).toThrow('descriptor: must have required property \'module\'');
  });

  it('should pass if `module` is defined but `recipient` undefined', () => {
    const invalidMessage = {
      recordId   : 'anyRecordId',
      contextId  : 'anyContextId',
      descriptor : {
        interface        : 'Records',
        method           : 'Write',
        module           : 'http://foo.bar',
        // recipient    : 'did:example:anyone', // intentionally missing
        modulePath       : 'foo/bar',
        schema           : 'http://foo.bar/schema',
        dataCid          : 'anyCid',
        dataFormat       : 'application/json',
        dataSize         : 123,
        dateCreated      : '2022-12-19T10:20:30.123456Z',
        messageTimestamp : '2022-12-19T10:20:30.123456Z'
      },
      authorization: TestDataGenerator.generateAuthorization()
    };

    expect(() => Message.validateJsonSchema(invalidMessage)).not.toThrow();
  });

  it('should pass if `module` and `recipient` are both defined', () => {
    const invalidMessage = {
      recordId   : 'anyRecordId',
      contextId  : 'anyContextId',
      descriptor : {
        interface        : 'Records',
        method           : 'Write',
        module           : 'http://foo.bar',
        recipient        : 'did:example:anyone',
        modulePath       : 'foo/bar',
        schema           : 'http://foo.bar/schema',
        dataCid          : 'anyCid',
        dataFormat       : 'application/json',
        dataSize         : 123,
        dateCreated      : '2022-12-19T10:20:30.123456Z',
        messageTimestamp : '2022-12-19T10:20:30.123456Z'
      },
      authorization: TestDataGenerator.generateAuthorization()
    };

    expect(() => Message.validateJsonSchema(invalidMessage)).not.toThrow();
  });

  it('should throw if published is false but datePublished is present', () => {
    const invalidMessage = {
      recordId   : 'anyRecordId',
      contextId  : 'anyContextId',
      descriptor : {
        interface        : 'Records',
        method           : 'Write',
        module           : 'http://example.com/module',
        modulePath       : 'foo',
        dataCid          : 'anyCid',
        dataFormat       : 'application/json',
        dataSize         : 123,
        messageTimestamp : '2022-12-19T10:20:30.123456Z',
        published        : false,
        dateCreated      : '2022-12-19T10:20:30.123456Z',
        datePublished    : '2022-12-19T10:20:30.123456Z' // must not be present when not published
      },
      authorization: TestDataGenerator.generateAuthorization()
    };

    expect(() => {
      Message.validateJsonSchema(invalidMessage);
    }).toThrow('published: must be equal to one of the allowed values');
  });

  it('should throw if published is true but datePublished is missing', () => {
    const invalidMessage = {
      recordId   : 'anyRecordId',
      contextId  : 'anyContextId',
      descriptor : {
        interface        : 'Records',
        method           : 'Write',
        module           : 'http://example.com/module',
        modulePath       : 'foo',
        dataCid          : 'anyCid',
        dataFormat       : 'application/json',
        dataSize         : 123,
        dateCreated      : '2022-12-19T10:20:30.123456Z',
        messageTimestamp : '2022-12-19T10:20:30.123456Z',
        published        : true //datePublished must be present
      },
      authorization: TestDataGenerator.generateAuthorization()
    };

    expect(() => {
      Message.validateJsonSchema(invalidMessage);
    }).toThrow('must have required property \'datePublished\'');
  });

  it('should throw if published is missing and datePublished is present', () => {
    const invalidMessage = {
      recordId   : 'anyRecordId',
      contextId  : 'anyContextId',
      descriptor : {
        interface        : 'Records',
        method           : 'Write',
        module           : 'http://example.com/module',
        modulePath       : 'foo',
        dataCid          : 'anyCid',
        dataFormat       : 'application/json',
        dataSize         : 123,
        dateCreated      : '2022-12-19T10:20:30.123456Z',
        messageTimestamp : '2022-12-19T10:20:30.123456Z',
        datePublished    : '2022-12-19T10:20:30.123456Z' //published must be present
      },
      authorization: TestDataGenerator.generateAuthorization()
    };

    expect(() => {
      Message.validateJsonSchema(invalidMessage);
    }).toThrow('must have required property \'published\'');
  });

  describe('selective publication encryption schema', () => {
    const validKeyId = 'A'.repeat(43);
    const validBase64Url32 = 'B'.repeat(43);

    const buildEncryptedMessage = (encryption: Record<string, unknown>): Record<string, unknown> => ({
      recordId   : 'anyRecordId',
      contextId  : 'anyContextId',
      descriptor : {
        interface        : 'Records',
        method           : 'Write',
        module           : 'http://example.com/module',
        modulePath       : 'page',
        dataCid          : 'anyCid',
        dataFormat       : 'application/json',
        dataSize         : 123,
        dateCreated      : '2022-12-19T10:20:30.123456Z',
        messageTimestamp : '2022-12-19T10:20:30.123456Z',
      },
      encryption,
      authorization: TestDataGenerator.generateAuthorization(),
    });

    const validContextKeyEncryption = (): Record<string, unknown> => ({
      algorithm          : 'X25519-HKDF-SHA256+A256KW',
      keyId              : validKeyId,
      derivationScheme   : 'context',
      module             : 'http://example.com/module',
      contextPath        : 'page',
      contextId          : 'anyContextId',
      ephemeralPublicKey : { kty: 'OKP', crv: 'X25519', x: validBase64Url32 },
      encryptedKey       : 'encryptedKeyValue',
    });

    const validContextKey = (): Record<string, unknown> => ({
      keyId            : validKeyId,
      publicKeyJwk     : { kty: 'OKP', crv: 'X25519', x: validBase64Url32 },
      sealedPrivateKey : {
        algorithm          : 'X25519-HKDF-SHA256+A256KW',
        derivationScheme   : 'contextSeal',
        keyId              : validKeyId,
        ephemeralPublicKey : { kty: 'OKP', crv: 'X25519', x: validBase64Url32 },
        encryptedKey       : 'sealedKeyValue',
      },
    });

    const validPublicKeyEntry = (): Record<string, unknown> => ({
      keyId         : validKeyId,
      privateKeyJwk : { kty: 'OKP', crv: 'X25519', x: validBase64Url32, d: validBase64Url32 },
    });

    it('should allow valid context keyEncryption, contextKey, and publicKeys', () => {
      const message = buildEncryptedMessage({
        algorithm            : 'A256CTR',
        initializationVector : 'AAAAAAAAAAAAAAAAAAAAAA',
        keyEncryption        : [validContextKeyEncryption()],
        contextKey           : validContextKey(),
        publicKeys           : [validPublicKeyEntry()],
      });

      expect(() => Message.validateJsonSchema(message)).not.toThrow();
    });

    it('should reject context keyEncryption with empty fields, wrong keyId length, or additional properties', () => {
      for (const field of ['module', 'contextPath', 'contextId']) {
        const entry = validContextKeyEncryption();
        entry[field] = '';
        expect(() => Message.validateJsonSchema(buildEncryptedMessage({
          algorithm            : 'A256CTR',
          initializationVector : 'AAAAAAAAAAAAAAAAAAAAAA',
          keyEncryption        : [entry],
        }))).toThrow();
      }

      const shortKeyIdEntry = validContextKeyEncryption();
      shortKeyIdEntry.keyId = 'A'.repeat(42);
      expect(() => Message.validateJsonSchema(buildEncryptedMessage({
        algorithm            : 'A256CTR',
        initializationVector : 'AAAAAAAAAAAAAAAAAAAAAA',
        keyEncryption        : [shortKeyIdEntry],
      }))).toThrow();

      const extraPropEntry = { ...validContextKeyEncryption(), unexpected: true };
      expect(() => Message.validateJsonSchema(buildEncryptedMessage({
        algorithm            : 'A256CTR',
        initializationVector : 'AAAAAAAAAAAAAAAAAAAAAA',
        keyEncryption        : [extraPropEntry],
      }))).toThrow();
    });

    it('should reject non-canonical contextKey.publicKeyJwk and invalid sealedPrivateKey', () => {
      const publicKeyWithKid = validContextKey();
      publicKeyWithKid.publicKeyJwk = { kty: 'OKP', crv: 'X25519', x: validBase64Url32, kid: validKeyId };
      expect(() => Message.validateJsonSchema(buildEncryptedMessage({
        algorithm            : 'A256CTR',
        initializationVector : 'AAAAAAAAAAAAAAAAAAAAAA',
        keyEncryption        : [validContextKeyEncryption()],
        contextKey           : publicKeyWithKid,
      }))).toThrow('must NOT have additional properties');

      const publicKeyWithD = validContextKey();
      publicKeyWithD.publicKeyJwk = { kty: 'OKP', crv: 'X25519', x: validBase64Url32, d: validBase64Url32 };
      expect(() => Message.validateJsonSchema(buildEncryptedMessage({
        algorithm            : 'A256CTR',
        initializationVector : 'AAAAAAAAAAAAAAAAAAAAAA',
        keyEncryption        : [validContextKeyEncryption()],
        contextKey           : publicKeyWithD,
      }))).toThrow('must NOT have additional properties');

      const wrongSealScheme = validContextKey();
      (wrongSealScheme.sealedPrivateKey as Record<string, unknown>).derivationScheme = 'seal';
      expect(() => Message.validateJsonSchema(buildEncryptedMessage({
        algorithm            : 'A256CTR',
        initializationVector : 'AAAAAAAAAAAAAAAAAAAAAA',
        keyEncryption        : [validContextKeyEncryption()],
        contextKey           : wrongSealScheme,
      }))).toThrow();

      const extraContextKeyProp = { ...validContextKey(), extra: 'nope' };
      expect(() => Message.validateJsonSchema(buildEncryptedMessage({
        algorithm            : 'A256CTR',
        initializationVector : 'AAAAAAAAAAAAAAAAAAAAAA',
        keyEncryption        : [validContextKeyEncryption()],
        contextKey           : extraContextKeyProp,
      }))).toThrow('must NOT have additional properties');
    });

    it('should enforce publicKeys array length [1, 1] and canonical privateKeyJwk shape', () => {
      expect(() => Message.validateJsonSchema(buildEncryptedMessage({
        algorithm            : 'A256CTR',
        initializationVector : 'AAAAAAAAAAAAAAAAAAAAAA',
        keyEncryption        : [validContextKeyEncryption()],
        contextKey           : validContextKey(),
        publicKeys           : [],
      }))).toThrow();

      expect(() => Message.validateJsonSchema(buildEncryptedMessage({
        algorithm            : 'A256CTR',
        initializationVector : 'AAAAAAAAAAAAAAAAAAAAAA',
        keyEncryption        : [validContextKeyEncryption()],
        contextKey           : validContextKey(),
        publicKeys           : [validPublicKeyEntry(), validPublicKeyEntry()],
      }))).toThrow();

      const privateKeyWithKid = validPublicKeyEntry();
      privateKeyWithKid.privateKeyJwk = { kty: 'OKP', crv: 'X25519', x: validBase64Url32, d: validBase64Url32, kid: validKeyId };
      expect(() => Message.validateJsonSchema(buildEncryptedMessage({
        algorithm            : 'A256CTR',
        initializationVector : 'AAAAAAAAAAAAAAAAAAAAAA',
        keyEncryption        : [validContextKeyEncryption()],
        contextKey           : validContextKey(),
        publicKeys           : [privateKeyWithKid],
      }))).toThrow('must NOT have additional properties');

      const privateKeyMissingD = validPublicKeyEntry();
      privateKeyMissingD.privateKeyJwk = { kty: 'OKP', crv: 'X25519', x: validBase64Url32 };
      expect(() => Message.validateJsonSchema(buildEncryptedMessage({
        algorithm            : 'A256CTR',
        initializationVector : 'AAAAAAAAAAAAAAAAAAAAAA',
        keyEncryption        : [validContextKeyEncryption()],
        contextKey           : validContextKey(),
        publicKeys           : [privateKeyMissingD],
      }))).toThrow();
    });
  });
});
