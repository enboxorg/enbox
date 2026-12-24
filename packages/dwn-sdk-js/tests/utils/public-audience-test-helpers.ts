import type { Jwk } from '@enbox/crypto';
import type { Persona } from './test-data-generator.js';
import type {
  DataEncodedRecordsWriteMessage,
  Dwn,
  DwnEncryption,
  ModuleDefinition,
  ModuleRuleSet,
  PublicAudienceBundle,
  PublicAudienceKeyEncryptionInput,
  RecordsWriteMessage,
  X25519KeyEncryptionInput,
} from '../../src/index.js';
import type { PrivateKeyJwk, PublicKeyJwk } from '../../src/types/jose-types.js';

import { expect } from 'bun:test';
import { X25519 } from '@enbox/crypto';

import { DataStream } from '../../src/utils/data-stream.js';
import { Encoder } from '../../src/utils/encoder.js';
import { Jws } from '../../src/utils/jws.js';
import { KeyDerivationScheme } from '../../src/utils/hd-key.js';
import { ModuleAction } from '../../src/types/modules-types.js';
import { Records } from '../../src/utils/records.js';
import { TestDataGenerator } from './test-data-generator.js';
import { Time } from '../../src/utils/time.js';
import {
  ContentEncryptionAlgorithm,
  Encryption,
  KeyAgreementAlgorithm,
  PUBLIC_AUDIENCE_DERIVATION_SCHEME,
  PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
  ROLE_AUDIENCE_DERIVATION_SCHEME,
} from '../../src/utils/encryption.js';
import { createAudienceControlWrite, installEncryptedModule, processControlWrite } from './encryption-control-test-utils.js';
import { getRuleSetAtPath, RecordsWrite } from '../../src/index.js';

export const NOTESD_PUBLIC_AUDIENCE_MODULE_URI = 'https://notesd.example/public-audience/v1';

export function createPublicAudienceWrapInput(input: {
  keyId: string;
  module: string;
  publicKey: PublicKeyJwk;
  rootContextId: string;
  rootPath: string;
}): PublicAudienceKeyEncryptionInput {
  return {
    algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
    derivationScheme : PUBLIC_AUDIENCE_DERIVATION_SCHEME,
    keyId            : input.keyId,
    module           : input.module,
    publicKey        : input.publicKey,
    rootContextId    : input.rootContextId,
    rootPath         : input.rootPath,
  };
}

export function createPublicAudienceDwnHelpers(dwn: Dwn): {
  admitMember: (tenant: Persona, options: Parameters<typeof buildPublicAudienceMemberWrite>[0]) => Promise<PublicAudienceMemberWriteFixture>;
  admitPage: (tenant: Persona, options: Parameters<typeof buildPublicAudienceRootWrite>[0]) => Promise<PublicAudienceRootWriteFixture>;
  publishPage: (tenant: Persona, sourceMessage: RecordsWriteMessage) => Promise<RecordsWriteMessage>;
  withdrawPage: (tenant: Persona, sourceMessage: RecordsWriteMessage) => Promise<RecordsWriteMessage>;
} {
  return {
    admitPage: async (
      tenant: Persona,
      options: Parameters<typeof buildPublicAudienceRootWrite>[0],
    ): Promise<PublicAudienceRootWriteFixture> => {
      const fix = await buildPublicAudienceRootWrite(options);
      expect((await dwn.processMessage(tenant.did, fix.message, { dataStream: fix.dataStream })).status.code).toBe(202);
      return fix;
    },
    admitMember: async (
      tenant: Persona,
      options: Parameters<typeof buildPublicAudienceMemberWrite>[0],
    ): Promise<PublicAudienceMemberWriteFixture> => {
      const fix = await buildPublicAudienceMemberWrite(options);
      expect((await dwn.processMessage(tenant.did, fix.message, { dataStream: fix.dataStream })).status.code).toBe(202);
      return fix;
    },
    publishPage: async (tenant: Persona, sourceMessage: RecordsWriteMessage): Promise<RecordsWriteMessage> => {
      const { recordsWrite } = await buildPublishRootUpdate({ sourceMessage, tenant });
      expect((await dwn.processMessage(tenant.did, recordsWrite.message)).status.code).toBe(202);
      return recordsWrite.message;
    },
    withdrawPage: async (tenant: Persona, sourceMessage: RecordsWriteMessage): Promise<RecordsWriteMessage> => {
      const recordsWrite = await buildWithdrawRootUpdate({ sourceMessage, tenant });
      expect((await dwn.processMessage(tenant.did, recordsWrite.message)).status.code).toBe(202);
      return recordsWrite.message;
    },
  };
}

export type RoleAudienceFixture = {
  keyId: string;
  module: string;
  publicKey: PublicKeyJwk;
  rolePath: string;
};

export type NotesdPublicAudienceSetup = {
  definition: ModuleDefinition;
  moduleUri: string;
  notebook: RecordsWriteMessage;
  roleAudiences: RoleAudienceFixture[];
};

export type PublicAudienceRootWriteFixture = {
  audiencePrivateKeyBytes: Uint8Array;
  ciphertext: Uint8Array;
  dataStream: ReadableStream<Uint8Array>;
  message: RecordsWriteMessage;
  plaintext: Uint8Array;
  publicAudience: PublicAudienceBundle;
  recordsWrite: RecordsWrite;
};

export type PublicAudienceMemberWriteFixture = {
  ciphertext: Uint8Array;
  dataStream: ReadableStream<Uint8Array>;
  message: RecordsWriteMessage;
  plaintext: Uint8Array;
  recordsWrite: RecordsWrite;
};

export function createNotesdPublicAudienceDefinition(
  moduleUri = NOTESD_PUBLIC_AUDIENCE_MODULE_URI,
): ModuleDefinition {
  return {
    module    : moduleUri,
    published : true,
    types     : {
      standaloneDoc : { schema: 'https://notesd.example/schemas/standalone-doc', dataFormats: ['application/json'], encryptionRequired: true },
      notebook      : { schema: 'https://notesd.example/schemas/notebook', dataFormats: ['application/json'] },
      admin         : { schema: 'https://notesd.example/schemas/admin', dataFormats: ['application/json'] },
      editor        : { schema: 'https://notesd.example/schemas/editor', dataFormats: ['application/json'] },
      viewer        : { schema: 'https://notesd.example/schemas/viewer', dataFormats: ['application/json'] },
      page          : { schema: 'https://notesd.example/schemas/page', dataFormats: ['application/json'], encryptionRequired: true },
      delta         : { schema: 'https://notesd.example/schemas/delta', dataFormats: ['application/octet-stream'], encryptionRequired: true },
      attachment    : { schema: 'https://notesd.example/schemas/attachment', dataFormats: ['application/octet-stream'], encryptionRequired: true },
      privateNote   : { schema: 'https://notesd.example/schemas/private-note', dataFormats: ['application/json'], encryptionRequired: true },
    },
    structure: {
      standaloneDoc : { $publishable: true },
      notebook      : {
        admin  : { $role: true },
        editor : { $role: true },
        viewer : { $role: true },
        page   : {
          $publishable    : true,
          $publicAudience : ['delta', 'attachment'],
          $actions        : [
            { role: 'notebook/admin', can: [ModuleAction.Read, ModuleAction.CoDelete] },
            { role: 'notebook/editor', can: [ModuleAction.Read] },
            { role: 'notebook/viewer', can: [ModuleAction.Read] },
          ],
          delta: {
            $immutable : true,
            $squash    : true,
            $actions   : [
              { role: 'notebook/admin', can: [ModuleAction.Create, ModuleAction.Read, ModuleAction.Squash] },
              { role: 'notebook/editor', can: [ModuleAction.Create, ModuleAction.Read] },
              { role: 'notebook/viewer', can: [ModuleAction.Read] },
            ],
          },
          attachment: {
            $immutable : true,
            $actions   : [
              { role: 'notebook/admin', can: [ModuleAction.Create, ModuleAction.Read] },
              { role: 'notebook/editor', can: [ModuleAction.Create, ModuleAction.Read] },
              { role: 'notebook/viewer', can: [ModuleAction.Read] },
            ],
          },
          privateNote: {},
        },
      },
    },
  };
}

async function encryptAtModulePath(input: {
  dataFormat?: string;
  definition: ModuleDefinition;
  extraKeyEncryptionInputs?: X25519KeyEncryptionInput[];
  modulePath: string;
  plaintext: Uint8Array;
  roleAudiences?: RoleAudienceFixture[];
  schema?: string;
}): Promise<{
  cek: Uint8Array;
  ciphertext: Uint8Array;
  dataFormat: string;
  iv: Uint8Array;
  keyEncryptionInputs: X25519KeyEncryptionInput[];
  pathKeyId: string;
  pathPublicKey: PublicKeyJwk;
  schema: string | undefined;
}> {
  const { definition, modulePath, plaintext } = input;
  const pathPublicKey = getRuleSetAtPath(modulePath, definition.structure)!.$keyAgreement!.publicKeyJwk;
  const pathKeyId = await Encryption.getKeyId(pathPublicKey);
  const typeDef = definition.types[modulePath.split('/').at(-1)!];
  const cek = TestDataGenerator.randomBytes(32);
  const iv = TestDataGenerator.randomBytes(16);
  const ciphertext = await Encryption.encrypt(ContentEncryptionAlgorithm.A256CTR, cek, iv, plaintext);
  const keyEncryptionInputs: X25519KeyEncryptionInput[] = [
    {
      algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
      derivationScheme : KeyDerivationScheme.ModulePath,
      keyId            : pathKeyId,
      publicKey        : pathPublicKey,
    },
    ...(input.extraKeyEncryptionInputs ?? []),
    ...(input.roleAudiences ?? []).map((audience): X25519KeyEncryptionInput => ({
      algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
      derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
      keyId            : audience.keyId,
      module           : audience.module,
      publicKey        : audience.publicKey,
      rolePath         : audience.rolePath,
    })),
  ];

  return {
    cek,
    ciphertext,
    dataFormat : input.dataFormat ?? typeDef.dataFormats?.[0] ?? 'application/octet-stream',
    iv,
    keyEncryptionInputs,
    pathKeyId,
    pathPublicKey,
    schema     : input.schema ?? typeDef.schema,
  };
}

export async function setupNotesdPublicAudienceNotebook(
  dwn: Dwn,
  tenant: Persona,
  options: {
    admin?: Persona;
    editor?: Persona;
    moduleUri?: string;
    viewer?: Persona;
  } = {},
): Promise<NotesdPublicAudienceSetup> {
  const moduleUri = options.moduleUri ?? NOTESD_PUBLIC_AUDIENCE_MODULE_URI;
  const definition = await installEncryptedModule(dwn, tenant, createNotesdPublicAudienceDefinition(moduleUri));

  const notebookWrite = await TestDataGenerator.generateRecordsWrite({
    author     : tenant,
    data       : Encoder.objectToBytes({ name: 'Team Notebook' }),
    dataFormat : 'application/json',
    module     : moduleUri,
    modulePath : 'notebook',
    schema     : 'https://notesd.example/schemas/notebook',
  });
  expect((await dwn.processMessage(tenant.did, notebookWrite.message, { dataStream: notebookWrite.dataStream })).status.code).toBe(202);

  const roleAudiences: RoleAudienceFixture[] = [];
  const roleAssignments: Array<[string, Persona | undefined, string]> = [
    ['notebook/admin', options.admin, 'https://notesd.example/schemas/admin'],
    ['notebook/editor', options.editor, 'https://notesd.example/schemas/editor'],
    ['notebook/viewer', options.viewer, 'https://notesd.example/schemas/viewer'],
  ];

  for (const [rolePath, member, schema] of roleAssignments) {
    const roleRuleSet = getRuleSetAtPath(rolePath, definition.structure) as ModuleRuleSet;
    const audience = await createAudienceControlWrite({
      author    : tenant,
      contextId : notebookWrite.message.contextId,
      module    : moduleUri,
      rolePath,
      roleRuleSet,
    });
    await processControlWrite(dwn, tenant.did, audience);
    roleAudiences.push({
      keyId     : audience.keyId,
      module    : moduleUri,
      publicKey : tenant.encryptionKeyPair.publicJwk,
      rolePath,
    });

    if (member !== undefined) {
      const roleWrite = await TestDataGenerator.generateRecordsWrite({
        author          : tenant,
        data            : Encoder.objectToBytes({ role: rolePath }),
        dataFormat      : 'application/json',
        module          : moduleUri,
        modulePath      : rolePath,
        parentContextId : notebookWrite.message.contextId,
        recipient       : member.did,
        schema,
      });
      expect((await dwn.processMessage(tenant.did, roleWrite.message, { dataStream: roleWrite.dataStream })).status.code).toBe(202);
    }
  }

  return { definition, moduleUri, notebook: notebookWrite.message, roleAudiences };
}

export async function buildPublicAudienceRootWrite(input: {
  author: Persona;
  dataFormat?: string;
  dateCreated?: string;
  definition: ModuleDefinition;
  delegatedGrant?: DataEncodedRecordsWriteMessage;
  messageTimestamp?: string;
  modulePath: string;
  parentContextId?: string;
  permissionGrantId?: string;
  plaintext?: Uint8Array;
  published?: boolean;
  roleAudiences?: RoleAudienceFixture[];
  schema?: string;
  signer?: Persona;
}): Promise<PublicAudienceRootWriteFixture> {
  const { author, definition, modulePath, parentContextId, published } = input;
  const plaintext = input.plaintext ?? Encoder.objectToBytes({ title: 'Page', body: 'Hello world' });
  const encrypted = await encryptAtModulePath({
    dataFormat    : input.dataFormat,
    definition,
    modulePath,
    plaintext,
    roleAudiences : input.roleAudiences,
    schema        : input.schema,
  });
  const timestamp = input.dateCreated ?? Time.getCurrentTimestamp();
  const messageTimestamp = input.messageTimestamp ?? timestamp;
  const datePublished = published === true ? messageTimestamp : undefined;

  const descriptor = await RecordsWrite.createDescriptor({
    data              : encrypted.ciphertext,
    dataFormat        : encrypted.dataFormat,
    dateCreated       : timestamp,
    datePublished,
    messageTimestamp,
    module            : definition.module,
    modulePath,
    parentContextId,
    permissionGrantId : input.permissionGrantId,
    published,
    schema            : encrypted.schema,
  });
  const recordId = await RecordsWrite.getEntryId(author.did, descriptor);
  const rootContextId = parentContextId === undefined || parentContextId === ''
    ? recordId
    : `${parentContextId}/${recordId}`;

  const audiencePrivateKey = await X25519.generateKey() as PrivateKeyJwk;
  const audiencePublicKey = await X25519.getPublicKey({ key: audiencePrivateKey }) as PublicKeyJwk;
  const audiencePrivateKeyBytes = await X25519.privateKeyToBytes({ privateKey: audiencePrivateKey });
  const audienceKeyId = await Encryption.getKeyId(audiencePublicKey);
  const sealedPrivateKey = await Encryption.wrapSeal({
    privateKeyBytes : audiencePrivateKeyBytes,
    keyInput        : {
      algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
      audienceKeyId,
      derivationScheme : PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
      keyId            : encrypted.pathKeyId,
      module           : definition.module,
      publicKey        : encrypted.pathPublicKey,
      rootContextId,
      rootPath         : modulePath,
    },
  });
  const publicAudience: PublicAudienceBundle = {
    keyId        : audienceKeyId,
    publicKeyJwk : audiencePublicKey,
    sealedPrivateKey,
  };

  const recordsWrite = await RecordsWrite.create({
    data            : encrypted.ciphertext,
    dataFormat      : encrypted.dataFormat,
    dateCreated     : timestamp,
    datePublished,
    delegatedGrant  : input.delegatedGrant,
    encryptionInput : {
      disclosedAudienceKey : published === true ? Encoder.bytesToBase64Url(audiencePrivateKeyBytes) : undefined,
      initializationVector : encrypted.iv,
      key                  : encrypted.cek,
      keyEncryptionInputs  : [
        ...encrypted.keyEncryptionInputs,
        createPublicAudienceWrapInput({
          keyId     : audienceKeyId,
          module    : definition.module,
          publicKey : audiencePublicKey,
          rootContextId,
          rootPath  : modulePath,
        }),
      ],
      publicAudience,
    },
    messageTimestamp,
    module            : definition.module,
    modulePath,
    parentContextId,
    permissionGrantId : input.permissionGrantId,
    published,
    recordId,
    schema            : encrypted.schema,
    signer            : Jws.createSigner(input.signer ?? author),
  });

  return {
    audiencePrivateKeyBytes,
    ciphertext : encrypted.ciphertext,
    dataStream : DataStream.fromBytes(encrypted.ciphertext),
    message    : recordsWrite.message,
    plaintext,
    publicAudience,
    recordsWrite,
  };
}

export async function buildPublicAudienceRootReplacement(input: {
  definition: ModuleDefinition;
  disclosedAudienceKey?: string;
  plaintext: Uint8Array;
  publicAudience?: PublicAudienceBundle;
  published?: boolean;
  roleAudiences?: RoleAudienceFixture[];
  signer: Persona;
  sourceMessage: RecordsWriteMessage;
}): Promise<{ ciphertext: Uint8Array; dataStream: ReadableStream<Uint8Array>; message: RecordsWriteMessage; recordsWrite: RecordsWrite }> {
  const { definition, sourceMessage } = input;
  const publicAudience = input.publicAudience ?? sourceMessage.encryption!.publicAudience!;
  const modulePath = sourceMessage.descriptor.modulePath;
  const encrypted = await encryptAtModulePath({
    definition,
    extraKeyEncryptionInputs: [createPublicAudienceWrapInput({
      keyId         : publicAudience.keyId,
      module        : definition.module,
      publicKey     : publicAudience.publicKeyJwk,
      rootContextId : sourceMessage.contextId,
      rootPath      : modulePath,
    })],
    modulePath,
    plaintext     : input.plaintext,
    roleAudiences : input.roleAudiences,
  });

  await Time.minimalSleep();
  const recordsWrite = await RecordsWrite.createFrom({
    data            : encrypted.ciphertext,
    encryptionInput : {
      disclosedAudienceKey : input.disclosedAudienceKey,
      initializationVector : encrypted.iv,
      key                  : encrypted.cek,
      keyEncryptionInputs  : encrypted.keyEncryptionInputs,
      publicAudience,
    },
    published           : input.published,
    recordsWriteMessage : sourceMessage,
    signer              : Jws.createSigner(input.signer),
  });

  return {
    ciphertext : encrypted.ciphertext,
    dataStream : DataStream.fromBytes(encrypted.ciphertext),
    message    : recordsWrite.message,
    recordsWrite,
  };
}

export async function buildPublicAudienceMemberWrite(input: {
  author: Persona;
  dataFormat?: string;
  dateCreated?: string;
  definition: ModuleDefinition;
  messageTimestamp?: string;
  modulePath: string;
  moduleRole?: string;
  parentPage: RecordsWriteMessage;
  plaintext?: Uint8Array;
  publicAudienceOverride?: X25519KeyEncryptionInput[];
  roleAudiences?: RoleAudienceFixture[];
  schema?: string;
  squash?: true;
}): Promise<PublicAudienceMemberWriteFixture> {
  const { author, definition, modulePath, parentPage } = input;
  const plaintext = input.plaintext ?? Encoder.stringToBytes(`member:${modulePath}`);
  const parentBundle = parentPage.encryption!.publicAudience!;
  const encrypted = await encryptAtModulePath({
    dataFormat               : input.dataFormat,
    definition,
    extraKeyEncryptionInputs : input.publicAudienceOverride ?? [createPublicAudienceWrapInput({
      keyId         : parentBundle.keyId,
      module        : definition.module,
      publicKey     : parentBundle.publicKeyJwk,
      rootContextId : parentPage.contextId,
      rootPath      : parentPage.descriptor.modulePath,
    })],
    modulePath,
    plaintext,
    roleAudiences : input.roleAudiences,
    schema        : input.schema,
  });

  const recordsWrite = await RecordsWrite.create({
    data            : encrypted.ciphertext,
    dataFormat      : encrypted.dataFormat,
    dateCreated     : input.dateCreated,
    encryptionInput : {
      initializationVector : encrypted.iv,
      key                  : encrypted.cek,
      keyEncryptionInputs  : encrypted.keyEncryptionInputs,
    },
    messageTimestamp : input.messageTimestamp,
    module           : definition.module,
    modulePath,
    moduleRole       : input.moduleRole,
    parentContextId  : parentPage.contextId,
    schema           : encrypted.schema,
    signer           : Jws.createSigner(author),
    squash           : input.squash,
  });

  return {
    ciphertext : encrypted.ciphertext,
    dataStream : DataStream.fromBytes(encrypted.ciphertext),
    message    : recordsWrite.message,
    plaintext,
    recordsWrite,
  };
}

export async function buildPublishRootUpdate(input: {
  delegatedGrant?: DataEncodedRecordsWriteMessage;
  messageTimestamp?: string;
  signer?: Persona;
  sourceMessage: RecordsWriteMessage;
  tenant: Persona;
}): Promise<{ disclosedAudienceKey: string; recordsWrite: RecordsWrite }> {
  const { sourceMessage, tenant } = input;
  const bundle = sourceMessage.encryption!.publicAudience!;
  const pathPrivateKeyBytes = await Records.derivePrivateKey({
    derivationPath    : [],
    derivationScheme  : KeyDerivationScheme.ModulePath,
    derivedPrivateKey : tenant.encryptionKeyPair.privateJwk,
    rootKeyId         : tenant.keyId,
  }, Records.constructKeyDerivationPathUsingModulePathScheme(sourceMessage.descriptor));
  const pathPrivateKey = await X25519.bytesToPrivateKey({ privateKeyBytes: pathPrivateKeyBytes });
  const audiencePrivateKeyBytes = await Encryption.unwrapSeal({
    audienceKeyId       : bundle.keyId,
    module              : sourceMessage.descriptor.module,
    recipientPrivateKey : pathPrivateKey as Jwk,
    rootContextId       : sourceMessage.contextId,
    rootPath            : sourceMessage.descriptor.modulePath,
    seal                : bundle.sealedPrivateKey,
  });
  const disclosedAudienceKey = Encoder.bytesToBase64Url(audiencePrivateKeyBytes);
  const encryption: DwnEncryption = {
    ...sourceMessage.encryption!,
    disclosedAudienceKey,
  };
  await Time.minimalSleep();
  const recordsWrite = await RecordsWrite.createFrom({
    delegatedGrant      : input.delegatedGrant,
    encryption,
    messageTimestamp    : input.messageTimestamp,
    published           : true,
    recordsWriteMessage : sourceMessage,
    signer              : Jws.createSigner(input.signer ?? tenant),
  });
  return { disclosedAudienceKey, recordsWrite };
}

export async function buildWithdrawRootUpdate(input: {
  delegatedGrant?: DataEncodedRecordsWriteMessage;
  messageTimestamp?: string;
  signer?: Persona;
  sourceMessage: RecordsWriteMessage;
  tenant: Persona;
}): Promise<RecordsWrite> {
  await Time.minimalSleep();
  return RecordsWrite.createFrom({
    delegatedGrant      : input.delegatedGrant,
    messageTimestamp    : input.messageTimestamp,
    published           : false,
    recordsWriteMessage : input.sourceMessage,
    signer              : Jws.createSigner(input.signer ?? input.tenant),
  });
}
