import type { DidResolver } from '@enbox/dids';
import type {
  DataEncodedRecordsWriteMessage,
  DerivedPrivateJwk,
  EncryptionControlAudiencePayload,
  EncryptionControlDeliveryPayload,
  EncryptionControlSeal,
  EncryptionInput,
  EncryptionKeyDeriver,
  GrantKeyEligibleRecordsScope,
  GrantKeyModulePathScope,
  KeyDecrypter,
  KeyDecrypterDerivationScheme,
  ModuleDefinition,
  PermissionGrant,
  PublicAudienceBundle,
  RecordsWriteMessage,
  ResolvedModuleGraph,
  ResolvedRoleReference,
  RoleAudienceKeyMaterial,
  WrappedGrantKeyEnvelope,
} from '@enbox/dwn-sdk-js';
import type { PrivateKeyJwk, PublicKeyJwk } from '@enbox/crypto';

import type { EnboxPlatformAgent } from './types/agent.js';
import type {
  DecryptRecordDataParams,
  DwnMessageReply,
  DwnResponse,
  ProcessDwnRequest,
} from './types/dwn.js';

import {
  assertWrappedGrantKeyEnvelope,
  authenticate,
  Cid,
  ContentEncryptionAlgorithm,
  DataStream,
  DwnInterfaceName,
  DwnMethodName,
  PermissionGrant as DwnPermissionGrant,
  Encoder,
  Encryption,
  ENCRYPTION_CONTROL_AUDIENCE_PATH,
  ENCRYPTION_CONTROL_AUDIENCE_SCHEMA_URI,
  ENCRYPTION_CONTROL_DELIVERY_PATH,
  ENCRYPTION_CONTROL_DELIVERY_SCHEMA_URI,
  EncryptionControlDeliveryRecipientAuthority,
  EncryptionModule,
  getGrantKeyDeliveryScopes,
  getRoleAudienceContextId,
  grantKeyScopeCoversDeliveredScope,
  HdKey,
  isGrantKeyEligibleRecordsScope,
  KeyAgreementAlgorithm,
  KeyDerivationScheme,
  Message,
  PermissionConditionPublication,
  PermissionScopeMatcher,
  PermissionsModule,
  PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
  Records,
  RecordsWrite,
  ROLE_AUDIENCE_DERIVATION_SCHEME,
  SEAL_DERIVATION_SCHEME,
  Time,
  WRAPPED_GRANT_KEY_FORMAT,
} from '@enbox/dwn-sdk-js';
import { canonicalJsonStringify, logger } from '@enbox/common';
import { Ed25519, isX25519PublicJwk, X25519 } from '@enbox/crypto';

import type { RemoteReadOutcome } from './dwn-read-through.js';

import { AudienceControlWriteError } from './audience-key-delivery.js';
import { DwnInterface } from './types/dwn.js';
import { loadAgentModuleGraph } from './dwn-module-graph.js';
import {
  processDwnRequestWithRemoteFallback as processDwnReadThrough,
  processDwnRequestWithRemoteFallbackDetailed as processDwnReadThroughDetailed,
} from './dwn-read-through.js';

const GRANT_KEY_DERIVATION_PATH = [
  KeyDerivationScheme.ModulePath,
  EncryptionModule.uri,
  EncryptionModule.grantKeyPath,
];

type DelegateDecryptionKeyCache = {
  get(key: string): DelegateDecryptionKeyEntry[] | undefined;
  set?(key: string, value: DelegateDecryptionKeyEntry[]): void;
};

type ResolveKeyDecrypterParams = {
  agent: EnboxPlatformAgent;
  authorDid: string;
  recordsWrite: RecordsWriteMessage;
  targetDid: string | undefined;
  delegateDecryptionKeyCache?: DelegateDecryptionKeyCache;
  granteeDid?: string;
  audienceDecryptionKeyCache?: AudienceDecryptionKeyCache;
  delegatedGrant?: DataEncodedRecordsWriteMessage;
  moduleRole?: string;
  failureAccumulator?: AudienceDecryptFailureAccumulator;
};

export type AudienceDecryptionKeyCache = {
  get(key: string): AudienceDecryptionKeyEntry | undefined;
  set?(key: string, value: AudienceDecryptionKeyEntry): void;
};

type X25519KeyMaterialBase = {
  algorithm: typeof KeyAgreementAlgorithm.X25519HkdfSha256A256Kw;
  derivationScheme: string;
  keyId: string;
  publicKeyJwk: PublicKeyJwk;
  privateKeyJwk: PrivateKeyJwk;
};

type X25519ModulePathKeyMaterial = X25519KeyMaterialBase & {
  derivationScheme: typeof KeyDerivationScheme.ModulePath;
  derivationPath: string[];
};

type GrantKeyPayload = {
  grantId: string;
  scope: GrantKeyModulePathScope;
  keyMaterial: X25519ModulePathKeyMaterial;
};

type HydrateAudienceKeyParams = {
  agent: EnboxPlatformAgent;
  sourceDid: string;
  recipientDid: string;
  module: string;
  contextId: string;
  rolePath: string;
  keyId: string;
  granteeDid?: string;
  delegatedGrant?: DataEncodedRecordsWriteMessage;
  delegateDecryptionKeyCache?: DelegateDecryptionKeyCache;
  failureAccumulator?: AudienceDecryptFailureAccumulator;
  preferDelivery?: boolean;
};

/** The actor a `$encryption/delivery` query is authored as (optionally via a delegated grant). */
export type AudienceDeliveryReadActor = {
  authorDid: string;
  delegatedGrant?: DataEncodedRecordsWriteMessage;
  granteeDid?: string;
};

export type EncodedRecordsWriteMessage = RecordsWriteMessage & { encodedData?: string };


type AudienceRecordCandidate = {
  message: EncodedRecordsWriteMessage;
  payload: EncryptionControlAudiencePayload;
};

export type AudienceKeyPayload = EncryptionControlDeliveryPayload;

export type AudienceDecryptionKeyEntry = {
  sourceDid: string;
  recipientDid: string;
  module: string;
  contextId: string;
  rolePath: string;
  keyMaterial: RoleAudienceKeyMaterial;
};

/**
 * Machine-readable cause of a recipient-side role-audience decrypt failure.
 *
 * - `'not-wrapped-for-role'` — the record's `keyEncryption` carries no role-audience entry: it was
 *   written under a module revision without the role's read rule, so no key delivery can ever make
 *   it role-readable — the record must be re-written to heal.
 * - `'delivery-missing'` — the record's role-audience entry resolved (the audience record exists),
 *   but no `$encryption/delivery` record wraps that key to this recipient. Only asserted from an
 *   authoritative 200-empty lookup: the remote DWN was consulted successfully or was not needed
 *   because the source tenant is locally managed by this agent, AND the querying actor fully
 *   enumerates the recipient's deliveries (the tenant, or the addressed recipient itself) — a
 *   delegated actor's visibility-filtered empty result, a non-200 reply, and a foreign tenant whose
 *   remote was never consulted never classify here.
 * - `'role-not-held'` — a delivery candidate was found but verification rejected the recipient
 *   because no active `$role` record backs the delivery (the role was revoked or never granted).
 *   Only asserted from an authoritative 200-empty role lookup under the same source-tenant
 *   authority rule; a non-200 reply, an unreachable remote, or an unconsulted foreign tenant
 *   classifies as `'remote-unverifiable'` instead.
 * - `'audience-superseded'` — the record is wrapped to a role-audience key that is not the tuple's
 *   current audience key (an older or purged audience); delivering the current key cannot open it —
 *   the record must be re-encrypted to the current audience.
 * - `'remote-unverifiable'` — the audience/delivery/role lookups did not return an authoritative
 *   result: empty locally with the remote DWN unreachable or never consulted for a foreign tenant,
 *   a non-200 reply, or a lookup that failed outright — so absence cannot be asserted.
 * - `'unknown'` — no specific cause was observed; the original failure detail is preserved.
 *
 * A record wrapped for multiple roles carries one role-audience entry per role-read rule, and each
 * entry is one decryption route. Per-route outcomes aggregate conservatively: a definitive negative
 * (`'delivery-missing'`, `'role-not-held'`, `'audience-superseded'`) is only reported when EVERY
 * route reached a definitive dead-end; any unverifiable route makes the overall cause
 * `'remote-unverifiable'` (the record might still decrypt once that route is reachable), and any
 * unexplained route makes it `'unknown'`. Per-route outcomes are enumerated in `detail`.
 */
export type AudienceDecryptFailureCause =
  | 'not-wrapped-for-role'
  | 'delivery-missing'
  | 'role-not-held'
  | 'audience-superseded'
  | 'remote-unverifiable'
  | 'unknown';

/**
 * Typed recipient-side decrypt failure raised while resolving application
 * record data (`decryptRecordData` and `resolveKeyDecrypter`). Carries the most specific
 * {@link AudienceDecryptFailureCause} observed while resolving the record's decryption key, plus the
 * record coordinates apps need to attribute the failure. Non-role decrypt failures that flow through
 * the same wrap sites surface as cause `'unknown'` with the original detail preserved.
 * Re-exported from `@enbox/api` so apps can catch it from record data rejections.
 */
export class AudienceDecryptError extends Error {
  public readonly cause: AudienceDecryptFailureCause;
  public readonly detail: string;
  public readonly module?: string;
  public readonly recipientDid?: string;
  public readonly recordId: string;

  public constructor(init: {
    cause: AudienceDecryptFailureCause;
    detail: string;
    module?: string;
    recipientDid?: string;
    recordId: string;
  }) {
    super(`AgentDwnApi: Failed to decrypt record '${init.recordId}'. Cause: ${init.cause}. ${init.detail}`);
    this.name = 'AudienceDecryptError';
    this.cause = init.cause;
    this.detail = init.detail;
    this.module = init.module;
    this.recipientDid = init.recipientDid;
    this.recordId = init.recordId;
  }
}

/**
 * Ranks {@link AudienceDecryptFailureCause} values so the most specific observation wins WITHIN one
 * role route (or the route-less base scope). Across routes the aggregation is conservative instead:
 * any unverifiable route dominates definitive negatives from other routes.
 */
const AUDIENCE_DECRYPT_CAUSE_PRIORITY: Record<AudienceDecryptFailureCause, number> = {
  'unknown'              : 0,
  'not-wrapped-for-role' : 1,
  'remote-unverifiable'  : 2,
  'delivery-missing'     : 3,
  'audience-superseded'  : 4,
  'role-not-held'        : 5,
};

/** One role-audience entry's classified outcome: the route label is the entry's role path. */
type AudienceDecryptRouteOutcome = {
  label: string;
  cause: AudienceDecryptFailureCause;
  detail?: string;
};

/**
 * Collects decrypt-failure observations along the role-audience hydration flow so the final throw
 * site can construct an {@link AudienceDecryptError}. Observations are scoped per role route (one
 * route per role-audience entry attempted); route outcomes aggregate conservatively — a definitive
 * negative is reported only when every route reached a definitive dead-end, any unverifiable route
 * yields `'remote-unverifiable'`, and any unexplained route yields `'unknown'`. Secondary
 * observations (skipped deliveries, skipped grantKeys) are kept as notes appended to the error
 * detail instead of being swallowed by logging alone.
 */
class AudienceDecryptFailureAccumulator {
  private _baseCause: AudienceDecryptFailureCause = 'unknown';
  private _baseDetail: string | undefined;
  private readonly _notes: string[] = [];
  private readonly _routes: AudienceDecryptRouteOutcome[] = [];
  private _activeRoute: AudienceDecryptRouteOutcome | undefined;

  public beginRoute(label: string): void {
    this.endRoute();
    this._activeRoute = { cause: 'unknown', label };
  }

  public endRoute(): void {
    if (this._activeRoute !== undefined) {
      this._routes.push(this._activeRoute);
      this._activeRoute = undefined;
    }
  }

  public record(cause: AudienceDecryptFailureCause, detail: string): void {
    if (this._activeRoute !== undefined) {
      if (AUDIENCE_DECRYPT_CAUSE_PRIORITY[cause] > AUDIENCE_DECRYPT_CAUSE_PRIORITY[this._activeRoute.cause]) {
        this._activeRoute.cause = cause;
        this._activeRoute.detail = detail;
      }
      return;
    }

    if (AUDIENCE_DECRYPT_CAUSE_PRIORITY[cause] > AUDIENCE_DECRYPT_CAUSE_PRIORITY[this._baseCause]) {
      this._baseCause = cause;
      this._baseDetail = detail;
    }
  }

  public note(detail: string): void {
    this._notes.push(detail);
  }

  public toError(params: {
    recordId: string;
    fallbackDetail: string;
    module?: string;
    recipientDid?: string;
  }): AudienceDecryptError {
    this.endRoute();
    const outcome = this.resolveOutcome();
    const detailParts = [outcome.detail ?? params.fallbackDetail];
    if (this._routes.length > 1) {
      const routeSummary = this._routes
        .map((route): string => `${route.label}: ${route.cause}`)
        .join('; ');
      detailParts.push(`Role routes: ${routeSummary}.`);
    }
    detailParts.push(...this._notes.slice(0, 5));
    return new AudienceDecryptError({
      cause        : outcome.cause,
      detail       : detailParts.join(' '),
      module       : params.module,
      recipientDid : params.recipientDid,
      recordId     : params.recordId,
    });
  }

  private resolveOutcome(): { cause: AudienceDecryptFailureCause; detail?: string } {
    if (this._routes.length === 0) {
      return { cause: this._baseCause, detail: this._baseDetail };
    }

    const unverifiableRoute = this._routes.find((route): boolean => route.cause === 'remote-unverifiable');
    if (unverifiableRoute !== undefined) {
      return { cause: 'remote-unverifiable', detail: unverifiableRoute.detail };
    }

    const unknownRoute = this._routes.find((route): boolean => route.cause === 'unknown');
    if (unknownRoute !== undefined) {
      return { cause: 'unknown', detail: unknownRoute.detail };
    }

    let winner = this._routes[0];
    for (const route of this._routes) {
      if (AUDIENCE_DECRYPT_CAUSE_PRIORITY[route.cause] > AUDIENCE_DECRYPT_CAUSE_PRIORITY[winner.cause]) {
        winner = route;
      }
    }
    return { cause: winner.cause, detail: winner.detail };
  }
}

/** Typed marker for the role-assignment verification rejection so hydration can classify it. */
class AudienceRoleNotHeldError extends Error {
  public constructor() {
    super('audience delivery recipient is not an active holder of the referenced role.');
  }
}

/**
 * Typed marker for a role-assignment verification that could not be completed: the role lookup did
 * not return an authoritative result (a non-200 reply, or an empty local projection with the remote
 * DWN unreachable), so the absence must not be read as revocation.
 */
class AudienceRoleUnverifiableError extends Error {
  public constructor(detail = 'the role lookup returned no authoritative result') {
    super(`audience delivery recipient role could not be verified: ${detail}; absence cannot be asserted.`);
  }
}

/**
 * Returns the IV/counter byte length for DWN content encryption.
 */
export function ivLength(_algorithm: ContentEncryptionAlgorithm): number {
  return 16;
}

/**
 * Builds a partial EncryptionInput object for a single key-encryption entry.
 */
export function buildEncryptionInput(
  dek: Uint8Array,
  iv: Uint8Array,
  keyId: string,
  publicKey: PublicKeyJwk,
  derivationScheme: typeof KeyDerivationScheme.ModulePath,
): EncryptionInput {
  return {
    initializationVector : iv,
    key                  : dek,
    keyEncryptionInputs  : [{
      algorithm: KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
      keyId,
      publicKey,
      derivationScheme,
    }],
  };
}

/**
 * Encrypts plaintext bytes and computes the CID of the resulting ciphertext.
 */
export async function encryptAndComputeCid(
  plaintextBytes: Uint8Array,
  dek: Uint8Array,
  iv: Uint8Array,
  algorithm: ContentEncryptionAlgorithm = ContentEncryptionAlgorithm.A256CTR,
): Promise<{ encryptedBytes: Uint8Array; dataCid: string; dataSize: number }> {
  const ciphertextStream = await Encryption.encryptStream(
    algorithm, dek, iv, DataStream.fromBytes(plaintextBytes),
  );
  const encryptedBytes = await DataStream.toBytes(ciphertextStream as ReadableStream<Uint8Array>);
  const cidStream = DataStream.fromBytes(encryptedBytes);
  const dataCid = await Cid.computeDagPbCidFromStream(cidStream);
  return { encryptedBytes, dataCid, dataSize: encryptedBytes.length };
}

/**
 * Resolves the encryption key info for a given DID.
 * Looks up the keyAgreement verification method in the DID document,
 * then resolves the corresponding KMS key URI.
 *
 * @param agent - The platform agent to use for DID resolution and key management
 * @param didUri - The DID URI to resolve encryption key info for
 * @returns keyId (fully qualified verification method ID), keyUri (KMS reference),
 *          and publicKeyJwk. No private key material is returned.
 * @throws If the DID has no keyAgreement verification method or it's not X25519.
 */
export async function getEncryptionKeyInfo(
  agent: EnboxPlatformAgent,
  didUri: string,
): Promise<{
  keyId: string;
  keyUri: string;
  publicKeyJwk: PublicKeyJwk;
}> {
  // 1. Resolve the DID document
  const { didDocument, didResolutionMetadata } = await agent.did.resolve(didUri);
  if (!didDocument) {
    throw new Error(
      `AgentDwnApi: Failed to resolve DID '${didUri}': ` +
      `${JSON.stringify(didResolutionMetadata)}`
    );
  }

  // 2. Find the keyAgreement verification method
  const keyAgreementRefs = didDocument.keyAgreement;
  if (!keyAgreementRefs || keyAgreementRefs.length === 0) {
    throw new Error(
      `AgentDwnApi: DID '${didUri}' does not have a keyAgreement ` +
      `verification method. Create the identity with an X25519 key ` +
      `with keyAgreement purpose to use module encryption.`
    );
  }

  // 3. Resolve the verification method (handle both inline and string refs)
  const keyAgreementRef = keyAgreementRefs[0];
  let verificationMethod;
  if (typeof keyAgreementRef === 'string') {
    const fragment = keyAgreementRef.includes('#')
      ? keyAgreementRef.split('#').pop()
      : keyAgreementRef;
    verificationMethod = didDocument.verificationMethod?.find(
      vm => vm.id.endsWith(`#${fragment}`)
    );
  } else {
    verificationMethod = keyAgreementRef;
  }

  if (!verificationMethod?.publicKeyJwk) {
    throw new Error(
      `AgentDwnApi: keyAgreement verification method for '${didUri}' ` +
      `does not contain a public key in JWK format.`
    );
  }

  // 4. Resolve or derive the X25519 key for encryption.
  // Standard case: the keyAgreement VM already has an X25519 key.
  // Delegate case: did:jwk with Ed25519 only — convert to X25519.
  // The Ed25519→X25519 conversion is a standard cryptographic operation
  // (RFC 8032 / libsodium). The converted X25519 key must already be
  // present in the agent's KMS (imported via the delegate PortableDid).
  let resolvedPublicKeyJwk = verificationMethod.publicKeyJwk;

  if (resolvedPublicKeyJwk.crv === 'Ed25519') {
    resolvedPublicKeyJwk = await Ed25519.convertPublicKeyToX25519({
      publicKey: resolvedPublicKeyJwk,
    });
  } else if (resolvedPublicKeyJwk.crv !== 'X25519') {
    throw new Error(
      `AgentDwnApi: keyAgreement key for '${didUri}' uses curve ` +
      `'${resolvedPublicKeyJwk.crv}', but DWN encryption requires ` +
      `'X25519' (or 'Ed25519' which is auto-converted).`
    );
  }

  // 5. Compute the KMS key URI (does NOT export the key)
  const keyUri = await agent.keyManager.getKeyUri({ key: resolvedPublicKeyJwk });

  return {
    keyId        : verificationMethod.id,
    keyUri,
    publicKeyJwk : resolvedPublicKeyJwk as PublicKeyJwk,
  };
}

/**
 * Builds a KMS-backed key unwrap callback.
 *
 * @param agent - The platform agent with access to the key manager
 * @param keyId - The root key ID
 * @param keyUri - The KMS key URI
 * @param derivationScheme - The key derivation scheme
 */
export function buildKmsDecryptCallback(
  agent: EnboxPlatformAgent,
  keyId: string,
  keyUri: string,
  derivationScheme: typeof KeyDerivationScheme.ModulePath,
): KeyDecrypter {
  const keyManager = agent.keyManager;
  return {
    rootKeyId       : keyId,
    derivationScheme,
    derivePublicKey : async (fullDerivationPath: string[]): Promise<PublicKeyJwk> => {
      return keyManager.derivePublicKey({
        keyUri,
        derivationPath: fullDerivationPath,
      });
    },
    decrypt: async (fullDerivationPath, keyUnwrapPayload): Promise<Uint8Array> => {
      return keyManager.unwrapContentKey({
        keyUri,
        derivationPath     : fullDerivationPath,
        encryptedKey       : keyUnwrapPayload.encryptedKey,
        ephemeralPublicKey : keyUnwrapPayload.ephemeralPublicKey,
      });
    },
  };
}

/**
 * Constructs an EncryptionKeyDeriver callback for the SDK.
 * The SDK calls derivePublicKey(path), the KMS performs HKDF + public key
 * computation internally. The private key never leaves the KMS.
 *
 * Analogous to getSigner() for signing operations.
 *
 * @param agent - The platform agent
 * @param didUri - The DID URI to create the key deriver for
 * @returns An EncryptionKeyDeriver callback object
 */
export async function getEncryptionKeyDeriver(
  agent: EnboxPlatformAgent,
  didUri: string,
): Promise<EncryptionKeyDeriver> {
  const { keyId, keyUri } = await getEncryptionKeyInfo(agent, didUri);
  const keyManager = agent.keyManager;

  return {
    rootKeyId        : keyId,
    derivationScheme : KeyDerivationScheme.ModulePath,
    derivePublicKey  : async (fullDerivationPath: string[]): Promise<PublicKeyJwk> => {
      return keyManager.derivePublicKey({
        keyUri,
        derivationPath: fullDerivationPath,
      });
    },
  };
}

/**
 * Constructs a ModulePath KeyDecrypter.
 *
 * @param agent - The platform agent
 * @param didUri - The DID URI to create the key decrypter for
 * @returns A KeyDecrypter callback object
 */
export async function getKeyDecrypter(
  agent: EnboxPlatformAgent,
  didUri: string,
): Promise<KeyDecrypter> {
  const { keyId, keyUri } = await getEncryptionKeyInfo(agent, didUri);
  return buildKmsDecryptCallback(agent, keyId, keyUri, KeyDerivationScheme.ModulePath);
}

/**
 * Builds a KeyDecrypter from a delivered module/path-derived private key.
 *
 * @param key - The delivered derived private key
 */
export function buildModulePathSubtreeDecrypter(
  key: DerivedPrivateJwk,
): KeyDecrypter {
  return {
    rootKeyId        : key.rootKeyId,
    derivationScheme : key.derivationScheme,
    derivePublicKey  : async (fullDerivationPath: string[]): Promise<PublicKeyJwk> => {
      const leafPrivateKeyBytes = await Records.derivePrivateKey(
        key, fullDerivationPath,
      );
      const leafPrivateKeyJwk = await X25519.bytesToPrivateKey({ privateKeyBytes: leafPrivateKeyBytes });
      return await X25519.getPublicKey({ key: leafPrivateKeyJwk }) as PublicKeyJwk;
    },
    decrypt: async (fullDerivationPath, keyUnwrapPayload): Promise<Uint8Array> => {
      const leafPrivateKeyBytes = await Records.derivePrivateKey(
        key, fullDerivationPath,
      );
      const leafPrivateKeyJwk = await X25519.bytesToPrivateKey({ privateKeyBytes: leafPrivateKeyBytes });
      return Encryption.unwrapKey(leafPrivateKeyJwk as any, keyUnwrapPayload.keyEncryption);
    },
  };
}

export function buildFixedPrivateKeyDecrypter(params: {
  keyId: string;
  derivationScheme: KeyDecrypterDerivationScheme;
  publicKeyJwk: PublicKeyJwk;
  privateKeyJwk: PrivateKeyJwk;
}): KeyDecrypter {
  return {
    rootKeyId        : params.keyId,
    derivationScheme : params.derivationScheme,
    derivePublicKey  : async (): Promise<PublicKeyJwk> => params.publicKeyJwk,
    decrypt          : async (_fullDerivationPath, keyUnwrapPayload): Promise<Uint8Array> => {
      return Encryption.unwrapKey(params.privateKeyJwk as any, keyUnwrapPayload.keyEncryption);
    },
  };
}

/** Cache entry shape for scope-aware delegate decryption keys. */
export type DelegateDecryptionKeyEntry = {
  grantorDid: string;
  module: string;
  scope: { kind: 'module' } | { kind: 'modulePath'; modulePath: string };
  derivedPrivateKey: DerivedPrivateJwk;
};

type GrantKeyDeliveryKey =
  | {
    kind: 'encrypted';
    granteeGrantKeyKeyId: string;
    granteeGrantKeyPublicKey: PublicKeyJwk;
  }
  | {
    kind: 'wrapped';
    granteeRootKeyId: string;
    granteeRootPublicKey: PublicKeyJwk;
  };

type GrantKeyRecordData = {
  dataBytes: Uint8Array;
  dataCid: string;
  dataSize: number;
  encryptionInput?: EncryptionInput;
};

type WrappedGrantKeyRecipient = {
  keyUri: string;
  rootKeyId: string;
};

class WrappedGrantKeyTargetMismatchError extends Error {
  public constructor(actualKeyId: string, expectedKeyId: string) {
    super(`AgentDwnApi: wrapped grantKey targets key '${actualKeyId}', expected '${expectedKeyId}'.`);
  }
}

/**
 * Creates durable grantKey records for read grants that carry encrypted module access.
 *
 * The record payload delivers the owner-derived ModulePath private key. Wallet-minted
 * delegates receive an encrypted `grantKey` record, while supplied delegates receive a
 * plaintext record carrying a wrapped envelope encrypted to their root X25519 key.
 */
export async function createGrantKeyRecordsForGrants(params: {
  agent: EnboxPlatformAgent;
  ownerDid: string;
  granteeDid: string;
  granteeRootPrivateKey?: PrivateKeyJwk;
  granteeRootPublicKey?: PublicKeyJwk;
  grantMessages: DataEncodedRecordsWriteMessage[];
  moduleDefinitions?: ModuleDefinition[];
}): Promise<DataEncodedRecordsWriteMessage[]> {
  const grantKeyRecords: DataEncodedRecordsWriteMessage[] = [];
  const moduleDefinitions = new Map(
    (params.moduleDefinitions ?? []).map((definition) => [definition.module, definition])
  );
  const deliveryKey = await resolveGrantKeyDeliveryKey(params);

  for (const grantMessage of params.grantMessages) {
    const grant = DwnPermissionGrant.parse(grantMessage);
    if (!isGrantKeyEligibleGrant(grant)) {
      continue;
    }

    const payloads = await buildGrantKeyPayloads(params.agent, params.ownerDid, grant, moduleDefinitions);
    for (const payload of payloads) {
      grantKeyRecords.push(await createGrantKeyRecordForPayload({
        agent      : params.agent,
        deliveryKey,
        grant,
        granteeDid : params.granteeDid,
        ownerDid   : params.ownerDid,
        payload,
      }));
    }
  }

  return grantKeyRecords;
}

async function resolveGrantKeyDeliveryKey(params: {
  granteeRootPrivateKey?: PrivateKeyJwk;
  granteeRootPublicKey?: PublicKeyJwk;
}): Promise<GrantKeyDeliveryKey> {
  if (params.granteeRootPrivateKey !== undefined) {
    if (params.granteeRootPublicKey !== undefined) {
      throw new Error('AgentDwnApi: createGrantKeyRecordsForGrants requires exactly one grantee root key.');
    }

    const granteeGrantKeyPublicKey = await derivePublicKeyFromPrivateKey(
      params.granteeRootPrivateKey,
      GRANT_KEY_DERIVATION_PATH,
    );

    return {
      kind                 : 'encrypted',
      granteeGrantKeyKeyId : await Encryption.getKeyId(granteeGrantKeyPublicKey),
      granteeGrantKeyPublicKey,
    };
  }

  if (params.granteeRootPublicKey === undefined) {
    throw new Error('AgentDwnApi: createGrantKeyRecordsForGrants requires exactly one grantee root key.');
  }

  return {
    kind                 : 'wrapped',
    granteeRootKeyId     : await Encryption.getKeyId(params.granteeRootPublicKey),
    granteeRootPublicKey : params.granteeRootPublicKey,
  };
}

async function createGrantKeyRecordForPayload(params: {
  agent: EnboxPlatformAgent;
  deliveryKey: GrantKeyDeliveryKey;
  grant: PermissionGrant;
  granteeDid: string;
  ownerDid: string;
  payload: GrantKeyPayload;
}): Promise<DataEncodedRecordsWriteMessage> {
  const payloadBytes = Encoder.objectToBytes(params.payload);
  const contentEncryptionAlgorithm = ContentEncryptionAlgorithm.A256CTR;
  const dataEncryptionKey = crypto.getRandomValues(new Uint8Array(32));
  const dataEncryptionIV = crypto.getRandomValues(new Uint8Array(ivLength(contentEncryptionAlgorithm)));
  const recordData = await buildGrantKeyRecordData({
    contentEncryptionAlgorithm,
    dataEncryptionIV,
    dataEncryptionKey,
    deliveryKey: params.deliveryKey,
    payloadBytes,
  });

  const { reply, message } = await params.agent.processDwnRequest({
    author        : params.ownerDid,
    target        : params.ownerDid,
    messageType   : DwnInterface.RecordsWrite,
    messageParams : {
      recipient  : params.granteeDid,
      module     : EncryptionModule.uri,
      modulePath : recordData.encryptionInput === undefined
        ? EncryptionModule.wrappedGrantKeyPath
        : EncryptionModule.grantKeyPath,
      schema: recordData.encryptionInput === undefined
        ? EncryptionModule.definition.types.wrappedGrantKey.schema
        : EncryptionModule.definition.types.grantKey.schema,
      dataFormat : 'application/json',
      dataCid    : recordData.dataCid,
      dataSize   : recordData.dataSize,
      ...(recordData.encryptionInput !== undefined ? { encryptionInput: recordData.encryptionInput } : {}),
      tags       : buildGrantKeyRecordTags(params.grant, params.payload),
    },
    dataStream: DataStream.fromBytes(recordData.dataBytes),
  });

  if (reply.status.code !== 202 && reply.status.code !== 409) {
    throw new Error(`AgentDwnApi: Failed to create grantKey record: ${reply.status.detail}`);
  }

  return {
    ...message!,
    encodedData: Encoder.bytesToBase64Url(recordData.dataBytes),
  } as DataEncodedRecordsWriteMessage;
}

function buildGrantKeyRecordTags(grant: PermissionGrant, payload: GrantKeyPayload): Record<string, string> {
  return {
    grantId : grant.id,
    module  : payload.scope.module,
    ...(payload.scope.modulePath !== undefined ? { modulePath: payload.scope.modulePath } : {}),
    keyId   : payload.keyMaterial.keyId,
  };
}

async function buildGrantKeyRecordData(params: {
  contentEncryptionAlgorithm: ContentEncryptionAlgorithm;
  dataEncryptionIV: Uint8Array;
  dataEncryptionKey: Uint8Array;
  deliveryKey: GrantKeyDeliveryKey;
  payloadBytes: Uint8Array;
}): Promise<GrantKeyRecordData> {
  if (params.deliveryKey.kind === 'encrypted') {
    return buildEncryptedGrantKeyRecordData({
      contentEncryptionAlgorithm : params.contentEncryptionAlgorithm,
      dataEncryptionIV           : params.dataEncryptionIV,
      dataEncryptionKey          : params.dataEncryptionKey,
      granteeGrantKeyKeyId       : params.deliveryKey.granteeGrantKeyKeyId,
      granteeGrantKeyPublicKey   : params.deliveryKey.granteeGrantKeyPublicKey,
      payloadBytes               : params.payloadBytes,
    });
  }

  return buildWrappedGrantKeyRecordData({
    contentEncryptionAlgorithm : params.contentEncryptionAlgorithm,
    dataEncryptionIV           : params.dataEncryptionIV,
    dataEncryptionKey          : params.dataEncryptionKey,
    granteeRootKeyId           : params.deliveryKey.granteeRootKeyId,
    granteeRootPublicKey       : params.deliveryKey.granteeRootPublicKey,
    payloadBytes               : params.payloadBytes,
  });
}

async function buildEncryptedGrantKeyRecordData(params: {
  contentEncryptionAlgorithm: ContentEncryptionAlgorithm;
  dataEncryptionIV: Uint8Array;
  dataEncryptionKey: Uint8Array;
  granteeGrantKeyKeyId: string;
  granteeGrantKeyPublicKey: PublicKeyJwk;
  payloadBytes: Uint8Array;
}): Promise<GrantKeyRecordData> {
  const encryptionInput = buildEncryptionInput(
    params.dataEncryptionKey,
    params.dataEncryptionIV,
    params.granteeGrantKeyKeyId,
    params.granteeGrantKeyPublicKey,
    KeyDerivationScheme.ModulePath,
  );
  const { encryptedBytes, dataCid, dataSize } = await encryptAndComputeCid(
    params.payloadBytes,
    params.dataEncryptionKey,
    params.dataEncryptionIV,
    params.contentEncryptionAlgorithm,
  );

  return {
    dataBytes: encryptedBytes,
    dataCid,
    dataSize,
    encryptionInput,
  };
}

async function buildWrappedGrantKeyRecordData(params: {
  contentEncryptionAlgorithm: ContentEncryptionAlgorithm;
  dataEncryptionIV: Uint8Array;
  dataEncryptionKey: Uint8Array;
  granteeRootKeyId: string;
  granteeRootPublicKey: PublicKeyJwk;
  payloadBytes: Uint8Array;
}): Promise<GrantKeyRecordData> {
  const ciphertext = await Encryption.encrypt(
    params.contentEncryptionAlgorithm,
    params.dataEncryptionKey,
    params.dataEncryptionIV,
    params.payloadBytes,
  );
  const encryption = await Encryption.buildEncryptionProperty({
    algorithm            : params.contentEncryptionAlgorithm,
    initializationVector : params.dataEncryptionIV,
    key                  : params.dataEncryptionKey,
    keyEncryptionInputs  : [{
      algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
      derivationScheme : KeyDerivationScheme.ModulePath,
      keyId            : params.granteeRootKeyId,
      publicKey        : params.granteeRootPublicKey,
    }],
  });
  const [{ derivationScheme: _derivationScheme, ...keyEncryption }] = encryption.keyEncryption;
  const envelope: WrappedGrantKeyEnvelope = {
    format            : WRAPPED_GRANT_KEY_FORMAT,
    keyEncryption,
    contentEncryption : {
      algorithm            : encryption.algorithm,
      initializationVector : encryption.initializationVector,
    },
    ciphertext: Encoder.bytesToBase64Url(ciphertext),
  };
  const dataBytes = Encoder.objectToBytes(envelope);
  const dataCid = await Cid.computeDagPbCidFromBytes(dataBytes);

  return {
    dataBytes,
    dataCid,
    dataSize: dataBytes.length,
  };
}

/**
 * Writes a durable audience record whose plaintext payload seals the audience private key to the tenant role-path key.
 */
export async function createAudienceRecord(params: {
  agent: EnboxPlatformAgent;
  sourceDid: string;
  authorDid: string;
  module: string;
  rolePath: string;
  contextId: string;
  sealingPublicKey: PublicKeyJwk;
  audienceKey?: AudienceKeyPayload;
  granteeDid?: string;
  permissionGrantId?: string;
  delegatedGrant?: DataEncodedRecordsWriteMessage;
  moduleRole?: string;
}): Promise<{
  audienceKey: AudienceKeyPayload;
  message: DataEncodedRecordsWriteMessage;
  payload: EncryptionControlAudiencePayload;
}> {
  const audienceKey = params.audienceKey ?? await generateAudienceKey({
    contextId : params.contextId,
    module    : params.module,
    rolePath  : params.rolePath,
  });
  const { keyMaterial } = audienceKey;
  const { keyId, privateKeyJwk, publicKeyJwk } = keyMaterial;
  const sealedPrivateKey = await sealAudiencePrivateKey({
    audienceKeyId    : keyId,
    contextId        : params.contextId,
    privateKeyJwk,
    module           : params.module,
    rolePath         : params.rolePath,
    sealingPublicKey : params.sealingPublicKey,
  });
  const payload: EncryptionControlAudiencePayload = {
    module    : params.module,
    rolePath  : params.rolePath,
    contextId : params.contextId,
    keyId,
    publicKeyJwk,
    sealedPrivateKey,
  };
  const payloadBytes = Encoder.objectToBytes(payload);

  const { reply, message } = await params.agent.processDwnRequest({
    author        : params.authorDid,
    granteeDid    : params.granteeDid,
    target        : params.sourceDid,
    messageType   : DwnInterface.RecordsWrite,
    messageParams : {
      delegatedGrant    : params.delegatedGrant,
      permissionGrantId : params.permissionGrantId,
      module            : params.module,
      modulePath        : ENCRYPTION_CONTROL_AUDIENCE_PATH,
      moduleRole        : params.moduleRole,
      schema            : ENCRYPTION_CONTROL_AUDIENCE_SCHEMA_URI,
      dataFormat        : 'application/json',
      dataSize          : payloadBytes.length,
      tags              : {
        module    : params.module,
        rolePath  : params.rolePath,
        contextId : params.contextId,
        keyId,
      },
    },
    dataStream: DataStream.fromBytes(payloadBytes),
  });

  if (reply.status.code !== 202 && reply.status.code !== 409) {
    throw new AudienceControlWriteError('create audience record', reply.status);
  }

  return {
    audienceKey,
    message: {
      ...message!,
      encodedData: Encoder.bytesToBase64Url(payloadBytes),
    } as DataEncodedRecordsWriteMessage,
    payload,
  };
}

/**
 * Generates fresh random role-audience key material for one source-module audience tuple.
 */
export async function generateAudienceKey(params: {
  module: string;
  rolePath: string;
  contextId: string;
}): Promise<AudienceKeyPayload> {
  const privateKeyJwk = await X25519.generateKey() as PrivateKeyJwk;
  const publicKeyJwk = await X25519.getPublicKey({ key: privateKeyJwk }) as PublicKeyJwk;
  const keyId = await Encryption.getKeyId(publicKeyJwk);
  const keyMaterial: RoleAudienceKeyMaterial = {
    algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
    derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
    keyId,
    privateKeyJwk,
    publicKeyJwk,
  };

  return {
    module    : params.module,
    rolePath  : params.rolePath,
    contextId : params.contextId,
    keyId,
    keyMaterial,
  };
}

/**
 * Writes a durable encrypted delivery record that wraps audience private key material to one recipient.
 */
export async function createAudienceDeliveryRecord(params: {
  agent: EnboxPlatformAgent;
  sourceDid: string;
  authorDid: string;
  recipientDid: string;
  recipientRolePublicKey: PublicKeyJwk;
  audienceKey: AudienceKeyPayload;
  recipientAuthority: EncryptionControlDeliveryRecipientAuthority;
  granteeDid?: string;
  permissionGrantId?: string;
  delegatedGrant?: DataEncodedRecordsWriteMessage;
  moduleRole?: string;
}): Promise<DataEncodedRecordsWriteMessage> {
  const payload: EncryptionControlDeliveryPayload = {
    module      : params.audienceKey.module,
    rolePath    : params.audienceKey.rolePath,
    contextId   : params.audienceKey.contextId,
    keyId       : params.audienceKey.keyId,
    keyMaterial : params.audienceKey.keyMaterial,
  };
  const payloadBytes = Encoder.objectToBytes(payload);
  const contentEncryptionAlgorithm = ContentEncryptionAlgorithm.A256CTR;
  const dataEncryptionKey = crypto.getRandomValues(new Uint8Array(32));
  const dataEncryptionIV = crypto.getRandomValues(new Uint8Array(ivLength(contentEncryptionAlgorithm)));
  const recipientRoleKeyId = await Encryption.getKeyId(params.recipientRolePublicKey);
  const encryptionInput = buildEncryptionInput(
    dataEncryptionKey,
    dataEncryptionIV,
    recipientRoleKeyId,
    params.recipientRolePublicKey,
    KeyDerivationScheme.ModulePath,
  );
  const { encryptedBytes, dataCid, dataSize } = await encryptAndComputeCid(
    payloadBytes,
    dataEncryptionKey,
    dataEncryptionIV,
    contentEncryptionAlgorithm,
  );

  const { reply, message } = await params.agent.processDwnRequest({
    author        : params.authorDid,
    granteeDid    : params.granteeDid,
    target        : params.sourceDid,
    messageType   : DwnInterface.RecordsWrite,
    messageParams : {
      delegatedGrant    : params.delegatedGrant,
      permissionGrantId : params.permissionGrantId,
      recipient         : params.recipientDid,
      module            : params.audienceKey.module,
      modulePath        : ENCRYPTION_CONTROL_DELIVERY_PATH,
      moduleRole        : params.moduleRole,
      schema            : ENCRYPTION_CONTROL_DELIVERY_SCHEMA_URI,
      dataFormat        : 'application/json',
      dataCid,
      dataSize,
      encryptionInput,
      tags              : {
        module             : params.audienceKey.module,
        rolePath           : params.audienceKey.rolePath,
        contextId          : params.audienceKey.contextId,
        keyId              : params.audienceKey.keyId,
        recipientAuthority : params.recipientAuthority,
      },
    },
    dataStream: DataStream.fromBytes(encryptedBytes),
  });

  if (reply.status.code !== 202 && reply.status.code !== 409) {
    throw new AudienceControlWriteError('create audience delivery record', reply.status);
  }

  return {
    ...message!,
    encodedData: Encoder.bytesToBase64Url(encryptedBytes),
  } as DataEncodedRecordsWriteMessage;
}

/**
 * Opens an audience seal and verifies the recovered private key against the audience record payload.
 */
export async function unsealAudienceKey(params: {
  payload: EncryptionControlAudiencePayload;
  sealingPrivateKey: PrivateKeyJwk;
}): Promise<RoleAudienceKeyMaterial> {
  const privateKeyBytes = await unwrapAudienceSeal({
    audienceKeyId     : params.payload.keyId,
    contextId         : params.payload.contextId,
    module            : params.payload.module,
    rolePath          : params.payload.rolePath,
    seal              : params.payload.sealedPrivateKey,
    sealingPrivateKey : params.sealingPrivateKey,
  });
  const privateKeyJwk = await X25519.bytesToPrivateKey({ privateKeyBytes }) as PrivateKeyJwk;
  const keyMaterial: RoleAudienceKeyMaterial = {
    algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
    derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
    keyId            : params.payload.keyId,
    privateKeyJwk,
    publicKeyJwk     : params.payload.publicKeyJwk,
  };

  await verifyAudienceKeyMaterial({
    keyMaterial,
    payload: {
      contextId : params.payload.contextId,
      keyId     : params.payload.keyId,
      module    : params.payload.module,
      rolePath  : params.payload.rolePath,
    },
    publicKeyJwk: params.payload.publicKeyJwk,
  });

  return keyMaterial;
}

/**
 * Verifies that delivered or unsealed audience key material matches the accepted audience record.
 */
export async function verifyAudienceKeyMaterial(params: {
  keyMaterial: RoleAudienceKeyMaterial;
  payload: {
    module: string;
    rolePath: string;
    contextId: string;
    keyId: string;
  };
  publicKeyJwk: PublicKeyJwk;
}): Promise<void> {
  const publicKeyId = await Encryption.getKeyId(params.keyMaterial.publicKeyJwk);
  const publicKeyFromPrivate = await X25519.getPublicKey({ key: params.keyMaterial.privateKeyJwk }) as PublicKeyJwk;
  const privateKeyId = await Encryption.getKeyId(publicKeyFromPrivate);

  if (params.keyMaterial.algorithm !== KeyAgreementAlgorithm.X25519HkdfSha256A256Kw ||
      params.keyMaterial.derivationScheme !== ROLE_AUDIENCE_DERIVATION_SCHEME ||
      params.keyMaterial.keyId !== params.payload.keyId ||
      params.keyMaterial.keyId !== publicKeyId ||
      params.keyMaterial.keyId !== privateKeyId ||
      !isPublicKeyJwkEqual(params.keyMaterial.publicKeyJwk, params.publicKeyJwk) ||
      !isPublicKeyJwkEqual(publicKeyFromPrivate, params.publicKeyJwk)) {
    throw new Error('audience key material does not match the audience record.');
  }
}

async function sealAudiencePrivateKey(params: {
  audienceKeyId: string;
  contextId: string;
  privateKeyJwk: PrivateKeyJwk;
  module: string;
  rolePath: string;
  sealingPublicKey: PublicKeyJwk;
}): Promise<EncryptionControlSeal> {
  return Encryption.wrapSeal({
    privateKeyBytes : await X25519.privateKeyToBytes({ privateKey: params.privateKeyJwk }),
    keyInput        : {
      algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
      audienceKeyId    : params.audienceKeyId,
      contextId        : params.contextId,
      derivationScheme : SEAL_DERIVATION_SCHEME,
      keyId            : await Encryption.getKeyId(params.sealingPublicKey),
      module           : params.module,
      publicKey        : params.sealingPublicKey,
      rolePath         : params.rolePath,
    },
  });
}

async function unwrapAudienceSeal(params: {
  audienceKeyId: string;
  contextId: string;
  module: string;
  rolePath: string;
  seal: EncryptionControlSeal;
  sealingPrivateKey: PrivateKeyJwk;
}): Promise<Uint8Array> {
  return Encryption.unwrapSeal({
    audienceKeyId       : params.audienceKeyId,
    contextId           : params.contextId,
    module              : params.module,
    recipientPrivateKey : params.sealingPrivateKey,
    rolePath            : params.rolePath,
    seal                : params.seal,
  });
}

/**
 * Generates a fresh random X25519 keypair for a `$publicAudience` root record and seals
 * its 32 private bytes to the tenant's root-path `$keyAgreement` public key.
 */
export async function createPublicAudienceBundle(params: {
  module: string;
  rootPath: string;
  rootContextId: string;
  sealingPublicKey: PublicKeyJwk;
  sealingKeyId?: string;
}): Promise<{
  bundle: PublicAudienceBundle;
  privateKeyBytes: Uint8Array;
}> {
  const privateKeyJwk = await X25519.generateKey() as PrivateKeyJwk;
  const publicKeyJwk = await X25519.getPublicKey({ key: privateKeyJwk }) as PublicKeyJwk;
  const privateKeyBytes = await X25519.privateKeyToBytes({ privateKey: privateKeyJwk });
  const keyId = await Encryption.getKeyId(publicKeyJwk);
  const sealingKeyId = params.sealingKeyId ?? await Encryption.getKeyId(params.sealingPublicKey);
  const sealedPrivateKey = await Encryption.wrapPublicAudienceSeal({
    privateKeyBytes,
    keyInput: {
      algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
      audienceKeyId    : keyId,
      derivationScheme : PUBLIC_AUDIENCE_SEAL_DERIVATION_SCHEME,
      keyId            : sealingKeyId,
      module           : params.module,
      publicKey        : params.sealingPublicKey,
      rootContextId    : params.rootContextId,
      rootPath         : params.rootPath,
    },
  });

  return {
    bundle: {
      keyId,
      publicKeyJwk,
      sealedPrivateKey,
    },
    privateKeyBytes,
  };
}

/**
 * Verifies that 32 recovered or disclosed X25519 private key bytes derive `publicAudience.publicKeyJwk.x`
 * and match `publicAudience.keyId`.
 */
export async function verifyPublicAudiencePrivateKeyBytes(
  privateKeyBytes: Uint8Array,
  publicAudience: PublicAudienceBundle,
): Promise<void> {
  if (privateKeyBytes.byteLength !== 32) {
    throw new Error(
      `AgentDwnApi: '$publicAudience' private key must be 32 bytes (got ${privateKeyBytes.byteLength}).`
    );
  }

  if (!isX25519PublicJwk(publicAudience.publicKeyJwk)) {
    throw new Error(
      `AgentDwnApi: '$publicAudience' publicKeyJwk must be a canonical OKP X25519 public key.`
    );
  }

  await X25519.validatePublicKey({ key: publicAudience.publicKeyJwk });
  const derivedPublicKey = await X25519.computePublicKey({
    key: {
      crv : 'X25519',
      d   : Encoder.bytesToBase64Url(privateKeyBytes),
      kty : 'OKP',
      x   : publicAudience.publicKeyJwk.x,
    },
  });
  const derivedKeyId = await Encryption.getKeyId(derivedPublicKey as PublicKeyJwk);
  if (derivedPublicKey.x !== publicAudience.publicKeyJwk.x || derivedKeyId !== publicAudience.keyId) {
    throw new Error(
      `AgentDwnApi: '$publicAudience' private key does not match publicKeyJwk or keyId '${publicAudience.keyId}'.`
    );
  }
}

/**
 * Opens `publicAudience.sealedPrivateKey` using the tenant's root-path KMS key or a covering
 * delegate read `grantKey`, and verifies the recovered 32 private key bytes against the bundle.
 */
export async function unsealPublicAudiencePrivateKey(params: {
  agent: EnboxPlatformAgent;
  authorDid: string;
  targetDid: string;
  module: string;
  rootPath: string;
  rootContextId: string;
  publicAudience: PublicAudienceBundle;
  granteeDid?: string;
  delegateDecryptionKeyCache?: DelegateDecryptionKeyCache;
}): Promise<Uint8Array> {
  if (params.authorDid !== params.targetDid) {
    throw new Error(
      `AgentDwnApi: Cannot unseal '$publicAudience' key for tenant '${params.targetDid}' ` +
      `as non-tenant author '${params.authorDid}'.`
    );
  }

  const sealingPrivateKey = await getRecipientModulePathPrivateKey({
    agent                      : params.agent,
    delegateDecryptionKeyCache : params.delegateDecryptionKeyCache,
    derivationPath             : getScopeDerivationPath(params.module, params.rootPath),
    granteeDid                 : params.granteeDid,
    module                     : params.module,
    modulePath                 : params.rootPath,
    recipientDid               : params.targetDid,
  });
  if (sealingPrivateKey === undefined) {
    throw new Error(
      `AgentDwnApi: No owner key or covering delegate read grantKey can unseal '$publicAudience' ` +
      `for '${params.module}/${params.rootPath}'.`
    );
  }

  const privateKeyBytes = await Encryption.unwrapPublicAudienceSeal({
    audienceKeyId       : params.publicAudience.keyId,
    module              : params.module,
    recipientPrivateKey : sealingPrivateKey,
    rootContextId       : params.rootContextId,
    rootPath            : params.rootPath,
    seal                : params.publicAudience.sealedPrivateKey,
  });

  await verifyPublicAudiencePrivateKeyBytes(privateKeyBytes, params.publicAudience);
  return privateKeyBytes;
}

/**
 * Cryptographically verified context for an active, directly published
 * `$publicAudience` root page. Held once per open reader view and passed into
 * scoped `publicAudience: true` anonymous reads, queries, counts, and subscriptions.
 */
export type VerifiedPublicAudienceContext = {
  /** Target tenant DID that owns the published page. */
  tenantDid: string;
  /** Canonical declaring module URI. */
  module: string;
  /** Declaring root module path (e.g. `'notebook/page'`). */
  rootPath: string;
  /** Stable `recordId` of the published root page. */
  rootRecordId: string;
  /** Full `contextId` of the published root page. */
  rootContextId: string;
  /** Thumbprint (`keyId`) of the page's `encryption.publicAudience` public key. */
  keyId: string;
  /** Verified 32-byte X25519 private key disclosed on the published page. */
  audiencePrivateKeyBytes: Uint8Array;
  /** The verified latest published root `RecordsWriteMessage`. */
  recordsWrite: RecordsWriteMessage;
  /** Optional list of declared direct child module paths permitted under this page. */
  allowedMemberPaths?: readonly string[];
};

/**
 * Authenticates a retained or fetched `$publicAudience` root `RecordsWrite` and verifies tenant
 * authorship (direct tenant or valid embedded `authorDelegatedGrant`), exact module/path/recordId/contextId,
 * and a valid `encryption.publicAudience` bundle.
 */
export async function verifyAuthenticatedPublicAudienceRootRecord(params: {
  didResolver: DidResolver;
  tenantDid: string;
  expectedModule: string;
  expectedRootPath: string;
  expectedRecordId: string;
  expectedContextId: string;
  message: RecordsWriteMessage;
}): Promise<PublicAudienceBundle> {
  const {
    didResolver,
    expectedContextId,
    expectedModule,
    expectedRecordId,
    expectedRootPath,
    message,
    tenantDid,
  } = params;

  const parsed = await RecordsWrite.parse(message);
  await authenticate(parsed.message.authorization, didResolver, parsed.message.attestation);

  if (parsed.author !== tenantDid) {
    throw new Error(
      `AgentDwnApi: '$publicAudience' root '${expectedRecordId}' is authored by '${parsed.author ?? 'unknown'}', ` +
      `expected tenant '${tenantDid}'.`
    );
  }

  const authorDelegatedGrant = parsed.message.authorization.authorDelegatedGrant;
  if (authorDelegatedGrant !== undefined) {
    await verifyEmbeddedAuthorDelegatedGrant({
      authorDelegatedGrant,
      expectedRecordId,
      parsed,
      tenantDid,
    });
  }

  if (
    parsed.message.recordId !== expectedRecordId ||
    parsed.message.contextId !== expectedContextId ||
    parsed.message.descriptor.module !== expectedModule ||
    parsed.message.descriptor.modulePath !== expectedRootPath
  ) {
    throw new Error(
      `AgentDwnApi: '$publicAudience' root '${parsed.message.recordId}' does not match expected ` +
      `(${expectedModule}, ${expectedRootPath}, ${expectedRecordId}, ${expectedContextId}).`
    );
  }

  const publicAudience = parsed.message.encryption?.publicAudience;
  if (publicAudience === undefined) {
    throw new Error(
      `AgentDwnApi: '$publicAudience' root '${expectedRecordId}' at '${expectedRootPath}' is missing encryption.publicAudience.`
    );
  }

  return structuredClone(publicAudience);
}

/**
 * Verifies that an embedded `authorDelegatedGrant` is an authentic initial `PermissionsModule`
 * grant record whose signed `dataCid`/`dataSize` match `encodedData`, and whose scope, active
 * window, and publication conditions authorize the root `RecordsWrite`.
 */
async function verifyEmbeddedAuthorDelegatedGrant(params: {
  authorDelegatedGrant: DataEncodedRecordsWriteMessage;
  expectedRecordId: string;
  parsed: RecordsWrite;
  tenantDid: string;
}): Promise<void> {
  const { authorDelegatedGrant, expectedRecordId, parsed, tenantDid } = params;

  if (
    authorDelegatedGrant.descriptor.module !== PermissionsModule.uri ||
    authorDelegatedGrant.descriptor.modulePath !== PermissionsModule.grantPath ||
    authorDelegatedGrant.descriptor.parentId !== undefined ||
    authorDelegatedGrant.descriptor.dataFormat !== 'application/json' ||
    Message.isSignedByAuthorDelegate(authorDelegatedGrant) ||
    !await RecordsWrite.isInitialWrite(authorDelegatedGrant)
  ) {
    throw new Error(
      `AgentDwnApi: '$publicAudience' root '${expectedRecordId}' authorDelegatedGrant is not a valid PermissionsModule grant record.`
    );
  }

  const grantBytes = Encoder.base64UrlToBytes(authorDelegatedGrant.encodedData);
  const actualDataCid = await Cid.computeDagPbCidFromBytes(grantBytes);
  RecordsWrite.validateDataIntegrity(
    authorDelegatedGrant.descriptor.dataCid,
    authorDelegatedGrant.descriptor.dataSize,
    actualDataCid,
    grantBytes.byteLength,
  );

  const grant = DwnPermissionGrant.parse(authorDelegatedGrant);
  if (
    grant.grantor !== tenantDid ||
    grant.grantee !== parsed.signer ||
    grant.scope.interface !== DwnInterfaceName.Records ||
    grant.scope.method !== DwnMethodName.Write ||
    !PermissionScopeMatcher.matches(grant.scope, {
      contextId  : parsed.message.contextId,
      module     : parsed.message.descriptor.module,
      modulePath : parsed.message.descriptor.modulePath,
    })
  ) {
    throw new Error(
      `AgentDwnApi: '$publicAudience' root '${expectedRecordId}' has an invalid or out-of-scope authorDelegatedGrant.`
    );
  }

  const signedTimestamp = parsed.message.descriptor.messageTimestamp;
  if (signedTimestamp < grant.dateGranted || signedTimestamp >= grant.dateExpires) {
    throw new Error(
      `AgentDwnApi: '$publicAudience' root '${expectedRecordId}' authorDelegatedGrant was not active at '${signedTimestamp}'.`
    );
  }

  if (
    (grant.conditions?.publication === PermissionConditionPublication.Required && parsed.message.descriptor.published !== true) ||
    (grant.conditions?.publication === PermissionConditionPublication.Prohibited && parsed.message.descriptor.published === true)
  ) {
    throw new Error(
      `AgentDwnApi: '$publicAudience' root '${expectedRecordId}' violates its authorDelegatedGrant publication condition.`
    );
  }
}

/**
 * Authenticates a directly published `$publicAudience` root `RecordsWrite` for anonymous readers.
 *
 * Reuses {@link verifyAuthenticatedPublicAudienceRootRecord} (including embedded
 * `authorDelegatedGrant` verification and publication condition checks), enforces
 * `descriptor.published === true`, validates `disclosedCek` and `disclosedAudienceKey`,
 * checks that `disclosedAudienceKey` derives `publicAudience.publicKeyJwk` and `keyId`,
 * and — when `initialWrite` is supplied — verifies that its `publicAudience` bundle matches.
 */
export async function verifyPublishedPublicAudienceRoot(params: {
  recordsWrite: RecordsWriteMessage;
  tenantDid: string;
  expectedModule: string;
  expectedRootPath: string;
  expectedRecordId: string;
  didResolver: DidResolver;
  initialWrite?: RecordsWriteMessage;
  allowedMemberPaths?: readonly string[];
}): Promise<VerifiedPublicAudienceContext> {
  const {
    allowedMemberPaths,
    didResolver,
    expectedModule,
    expectedRecordId,
    expectedRootPath,
    initialWrite,
    recordsWrite,
    tenantDid,
  } = params;

  const rootPathSegments = expectedRootPath.split('/');
  const contextSegments = typeof recordsWrite.contextId === 'string'
    ? recordsWrite.contextId.split('/')
    : [];
  const expectedParentId = rootPathSegments.length > 1
    ? contextSegments.at(-2)
    : undefined;
  if (
    contextSegments.length !== rootPathSegments.length ||
    contextSegments.some((segment): boolean => segment.length === 0) ||
    contextSegments.at(-1) !== expectedRecordId ||
    recordsWrite.descriptor.parentId !== expectedParentId
  ) {
    throw new Error(
      `AgentDwnApi: '$publicAudience' root '${expectedRecordId}' has invalid contextId ` +
      `'${recordsWrite.contextId}' or parentId '${recordsWrite.descriptor.parentId ?? ''}' for path '${expectedRootPath}'.`
    );
  }

  const publicAudience = await verifyAuthenticatedPublicAudienceRootRecord({
    didResolver,
    expectedContextId : recordsWrite.contextId,
    expectedModule,
    expectedRecordId,
    expectedRootPath,
    message           : recordsWrite,
    tenantDid,
  });

  if (recordsWrite.descriptor.published !== true) {
    throw new Error(
      `AgentDwnApi: '$publicAudience' root '${expectedRecordId}' is not published.`
    );
  }

  if (initialWrite !== undefined) {
    const initialBundle = await verifyAuthenticatedPublicAudienceRootRecord({
      didResolver,
      expectedContextId : recordsWrite.contextId,
      expectedModule,
      expectedRecordId,
      expectedRootPath,
      message           : initialWrite,
      tenantDid,
    });
    if (!await RecordsWrite.isInitialWrite(initialWrite)) {
      throw new Error(
        `AgentDwnApi: '$publicAudience' root '${expectedRecordId}' attached initialWrite is not an initial write.`
      );
    }
    if (canonicalJsonStringify(initialBundle) !== canonicalJsonStringify(publicAudience)) {
      throw new Error(
        `AgentDwnApi: '$publicAudience' root '${expectedRecordId}' bundle does not match its retained initial write.`
      );
    }
  }

  // `verifyAuthenticatedPublicAudienceRootRecord` ran `RecordsWrite.parse`, which
  // enforces both `disclosedCek` and `disclosedAudienceKey` whenever `published === true`
  // and `publicAudience` is present. Decode both explicitly and verify the private key
  // against the bundle's `publicKeyJwk` and `keyId`.
  Records.getDisclosedCekBytes(recordsWrite);
  const audiencePrivateKeyBytes = Records.getDisclosedAudienceKeyBytes(recordsWrite)!;
  await verifyPublicAudiencePrivateKeyBytes(audiencePrivateKeyBytes, publicAudience);

  return {
    ...(allowedMemberPaths === undefined ? {} : { allowedMemberPaths: [...allowedMemberPaths] }),
    audiencePrivateKeyBytes,
    keyId         : publicAudience.keyId,
    module        : recordsWrite.descriptor.module,
    recordsWrite,
    rootContextId : recordsWrite.contextId,
    rootPath      : recordsWrite.descriptor.modulePath,
    rootRecordId  : recordsWrite.recordId,
    tenantDid,
  };
}

/**
 * Attempts to resolve a delegate's decryption key from the scope-aware cache: first
 * a covering key already cached, then — if the cache supports writes — freshly
 * hydrated grant-key records merged into the cache and re-checked. Returns
 * `undefined` when no covering key is found by either path (the caller falls back
 * to role-audience delivery).
 */
async function resolveCachedDelegateDecryptionKey(params: {
  agent: EnboxPlatformAgent;
  targetDid: string;
  granteeDid: string;
  module: string;
  modulePath: string | undefined;
  delegateDecryptionKeyCache?: DelegateDecryptionKeyCache;
  failureAccumulator?: AudienceDecryptFailureAccumulator;
}): Promise<KeyDecrypter | undefined> {
  const { agent, targetDid, granteeDid, module, modulePath, delegateDecryptionKeyCache } = params;
  const cacheKey = `ddk~${granteeDid}`;
  const cachedKey = findCoveringDelegateKey(delegateDecryptionKeyCache?.get(cacheKey), targetDid, module, modulePath);
  if (cachedKey !== undefined) {
    return buildModulePathSubtreeDecrypter(cachedKey.derivedPrivateKey);
  }

  if (delegateDecryptionKeyCache?.set === undefined) {
    return undefined;
  }

  const hydratedKeys = await resolveGrantKeyRecords({
    agent,
    grantorDid         : targetDid,
    granteeDid,
    module,
    modulePath,
    failureAccumulator : params.failureAccumulator,
  });

  if (hydratedKeys.length === 0) {
    return undefined;
  }

  const mergedKeys = mergeDelegateDecryptionKeys(
    delegateDecryptionKeyCache.get(cacheKey) ?? [],
    hydratedKeys,
  );
  delegateDecryptionKeyCache.set(cacheKey, mergedKeys);

  const hydratedKey = findCoveringDelegateKey(mergedKeys, targetDid, module, modulePath);
  return hydratedKey !== undefined ? buildModulePathSubtreeDecrypter(hydratedKey.derivedPrivateKey) : undefined;
}

/**
 * Resolves the appropriate KeyDecrypter for a record's encryption scheme.
 *
 * Owners derive module-path keys directly from KMS. Delegates use delivered
 * module-wide or path-subtree decryption keys when available.
 *
 * @param params - Decryption resolution inputs.
 */
export async function resolveKeyDecrypter(params: ResolveKeyDecrypterParams): Promise<KeyDecrypter> {
  const {
    agent,
    audienceDecryptionKeyCache,
    authorDid,
    delegatedGrant,
    delegateDecryptionKeyCache,
    granteeDid,
    moduleRole,
    recordsWrite,
    targetDid,
  } = params;
  const failureAccumulator = params.failureAccumulator ?? new AudienceDecryptFailureAccumulator();

  if (granteeDid !== undefined) {
    // An exact invoked role selects its audience route; its delivery or source seal supplies the key.
    const invokedAudience = targetDid !== undefined &&
      targetDid !== authorDid &&
      moduleRole !== undefined
      ? await getResolvedRoleAudienceTarget({ agent, targetDid, authorDid, granteeDid, recordsWrite, moduleRole })
      : undefined;
    if (invokedAudience !== undefined) {
      // The delegate's owner key opens the role-holder delivery, not the foreign tenant's record.
      const audienceDecrypter = await resolveRoleAudienceDecrypter({
        agent,
        sourceDid      : targetDid,
        recipientDid   : authorDid,
        granteeDid,
        delegatedGrant,
        recordsWrite,
        resolvedRole   : invokedAudience.role,
        resolvedGraph  : invokedAudience.graph,
        preferDelivery : true,
        delegateDecryptionKeyCache,
        audienceDecryptionKeyCache,
        failureAccumulator,
      });
      if (audienceDecrypter !== undefined) {
        return audienceDecrypter;
      }

      throw failureAccumulator.toError({
        fallbackDetail : `no audience key for invoked role '${moduleRole}' opens encrypted record '${recordsWrite.recordId}'.`,
        module         : recordsWrite.descriptor.module,
        recipientDid   : authorDid,
        recordId       : recordsWrite.recordId,
      });
    }

    const module = recordsWrite.descriptor.module;
    const modulePath = recordsWrite.descriptor.modulePath;
    if (module && targetDid !== undefined) {
      const cachedDecrypter = await resolveCachedDelegateDecryptionKey({
        agent,
        targetDid,
        granteeDid,
        module,
        modulePath,
        delegateDecryptionKeyCache,
        failureAccumulator,
      });
      if (cachedDecrypter !== undefined) {
        return cachedDecrypter;
      }
    }

    const audienceDecrypter = await resolveRoleAudienceDecrypter({
      agent,
      sourceDid    : targetDid,
      recipientDid : authorDid,
      granteeDid,
      delegatedGrant,
      recordsWrite,
      delegateDecryptionKeyCache,
      audienceDecryptionKeyCache,
      failureAccumulator,
    });
    if (audienceDecrypter !== undefined) {
      return audienceDecrypter;
    }

    throw failureAccumulator.toError({
      fallbackDetail : `no delivered decryption key covers encrypted record '${recordsWrite.recordId}' for delegate '${granteeDid}'.`,
      module         : recordsWrite.descriptor.module,
      recipientDid   : authorDid,
      recordId       : recordsWrite.recordId,
    });
  }

  if (targetDid !== undefined && targetDid !== authorDid) {
    const audienceDecrypter = await resolveRoleAudienceDecrypter({
      agent,
      sourceDid    : targetDid,
      recipientDid : authorDid,
      delegatedGrant,
      recordsWrite,
      audienceDecryptionKeyCache,
      failureAccumulator,
    });
    if (audienceDecrypter !== undefined) {
      return audienceDecrypter;
    }
    if (!recordHasRoleAudienceKeyEncryption(recordsWrite)) {
      failureAccumulator.record(
        'not-wrapped-for-role',
        `the record carries no role-audience key-encryption entry: it was written under a module revision ` +
        `without the role's read rule, so no key delivery can make it role-readable — the record must be re-written to heal.`
      );
    }
  }

  return getKeyDecrypter(agent, authorDid);
}

/** Resolves an invoked role to its exact owning module and encryption route. */
async function getResolvedRoleAudienceTarget(params: {
  agent: EnboxPlatformAgent;
  targetDid: string;
  authorDid: string;
  granteeDid?: string;
  recordsWrite: RecordsWriteMessage;
  moduleRole: string;
}): Promise<{ graph: ResolvedModuleGraph; role: ResolvedRoleReference } | undefined> {
  const module = params.recordsWrite.descriptor.module;
  if (module === undefined || !recordHasRoleAudienceKeyEncryption(params.recordsWrite)) {
    return undefined;
  }
  const graph = await loadAgentModuleGraph({ ...params, module });
  const role = graph.resolveInvokedRole(params.moduleRole);
  return params.recordsWrite.encryption?.keyEncryption.some(entry =>
    entry.derivationScheme === ROLE_AUDIENCE_DERIVATION_SCHEME &&
    'rolePath' in entry && entry.module === role.owningModuleUri && entry.rolePath === role.owningModulePath
  ) === true ? { graph, role } : undefined;
}

/** Whether the record's encryption envelope wraps its data key to any role-audience key. */
function recordHasRoleAudienceKeyEncryption(recordsWrite: RecordsWriteMessage): boolean {
  return recordsWrite.encryption?.keyEncryption.some(
    (entry): boolean => entry.derivationScheme === ROLE_AUDIENCE_DERIVATION_SCHEME,
  ) === true;
}

/**
 * Decrypts a published encrypted record using its `encryption.disclosedCek`.
 * Buffers and verifies `dataCid` and `dataSize` before releasing plaintext.
 */
export async function decryptPublicRecordData(
  recordsWrite: RecordsWriteMessage,
  dataStream: ReadableStream<Uint8Array>,
): Promise<ReadableStream<Uint8Array>> {
  return Records.decryptPublic(recordsWrite, dataStream);
}

/**
 * Decrypts a `$publicAudience` member record using the verified parent page's
 * disclosed 32-byte X25519 audience private key.
 * Buffers and verifies `dataCid` and `dataSize` before releasing plaintext.
 */
export async function decryptPublicAudienceRecordData(
  recordsWrite: RecordsWriteMessage,
  dataStream: ReadableStream<Uint8Array>,
  audiencePrivateKeyBytes: Uint8Array,
): Promise<ReadableStream<Uint8Array>> {
  return Records.decryptWithPublicAudience(recordsWrite, dataStream, audiencePrivateKeyBytes);
}

/**
 * Unwraps the content encryption key (CEK) of an encrypted `RecordsWrite`
 * using the caller's authorized decryption route (owner KMS, read-grant
 * delegate, or active role-audience holder).
 */
export async function unwrapRecordCek(params: {
  agent: EnboxPlatformAgent;
  author: string;
  target: string;
  recordsWrite: RecordsWriteMessage;
  granteeDid?: string;
  delegatedGrant?: DataEncodedRecordsWriteMessage;
  moduleRole?: string;
  delegateDecryptionKeyCache?: DelegateDecryptionKeyCache;
  audienceDecryptionKeyCache?: AudienceDecryptionKeyCache;
}): Promise<Uint8Array> {
  const { recordsWrite } = params;
  const encryption = recordsWrite.encryption;
  if (encryption === undefined) {
    throw new Error(`AgentDwnApi: Record '${recordsWrite.recordId}' does not have an encryption envelope.`);
  }

  const keyDecrypter = await resolveKeyDecrypter({
    agent                      : params.agent,
    audienceDecryptionKeyCache : params.audienceDecryptionKeyCache,
    authorDid                  : params.author,
    delegatedGrant             : params.delegatedGrant,
    delegateDecryptionKeyCache : params.delegateDecryptionKeyCache,
    granteeDid                 : params.granteeDid,
    moduleRole                 : params.moduleRole,
    recordsWrite,
    targetDid                  : params.target,
  });

  const fullDerivationPath = Records.constructKeyDerivationPath(keyDecrypter.derivationScheme, recordsWrite);
  const publicKey = await keyDecrypter.derivePublicKey(fullDerivationPath);
  const keyId = await Encryption.getKeyId(publicKey);
  const matchingKeyEncryption = encryption.keyEncryption.find((entry): boolean =>
    entry.derivationScheme === keyDecrypter.derivationScheme && entry.keyId === keyId
  );
  if (matchingKeyEncryption === undefined) {
    throw new Error(
      `AgentDwnApi: Unable to find a matching key encryption entry for '${keyDecrypter.rootKeyId}' ` +
      `and '${keyDecrypter.derivationScheme}' while unwrapping CEK for record '${recordsWrite.recordId}'.`
    );
  }

  return keyDecrypter.decrypt(fullDerivationPath, {
    encryptedKey       : Encoder.base64UrlToBytes(matchingKeyEncryption.encryptedKey),
    ephemeralPublicKey : matchingKeyEncryption.ephemeralPublicKey,
    keyEncryption      : matchingKeyEncryption,
  });
}

/**
 * Returns application-readable data for one RecordsWrite message. Plaintext
 * records pass through unchanged; encrypted records are decrypted lazily from
 * the message envelope and the caller's authorization context.
 */
export async function decryptRecordData(
  params: DecryptRecordDataParams & {
    agent: EnboxPlatformAgent;
    delegateDecryptionKeyCache?: DelegateDecryptionKeyCache;
    audienceDecryptionKeyCache?: AudienceDecryptionKeyCache;
  },
): Promise<ReadableStream<Uint8Array>> {
  const {
    agent,
    audienceDecryptionKeyCache,
    author,
    dataStream,
    delegatedGrant,
    delegateDecryptionKeyCache,
    granteeDid,
    moduleRole,
    recordsWrite,
    target,
  } = params;

  if (recordsWrite.encryption === undefined) {
    return dataStream;
  }

  if (Records.getDisclosedCekBytes(recordsWrite) !== undefined) {
    return Records.decryptPublic(recordsWrite, dataStream);
  }

  const failureAccumulator = new AudienceDecryptFailureAccumulator();
  try {
    const keyDecrypter = await resolveKeyDecrypter({
      agent,
      audienceDecryptionKeyCache,
      authorDid : author,
      delegatedGrant,
      delegateDecryptionKeyCache,
      failureAccumulator,
      granteeDid,
      moduleRole,
      recordsWrite,
      targetDid : target,
    });

    return await Records.decrypt(recordsWrite, keyDecrypter, dataStream);
  } catch (error: any) {
    if (error instanceof AudienceDecryptError) {
      throw error;
    }
    throw failureAccumulator.toError({
      fallbackDetail : `Original error: ${error.message}`,
      module         : recordsWrite.descriptor.module,
      recipientDid   : author,
      recordId       : recordsWrite.recordId,
    });
  }
}

async function resolveRoleAudienceDecrypter(params: {
  agent: EnboxPlatformAgent;
  sourceDid: string | undefined;
  recipientDid: string;
  recordsWrite: RecordsWriteMessage;
  resolvedRole?: ResolvedRoleReference;
  resolvedGraph?: ResolvedModuleGraph;
  preferDelivery?: boolean;
  granteeDid?: string;
  delegatedGrant?: DataEncodedRecordsWriteMessage;
  delegateDecryptionKeyCache?: DelegateDecryptionKeyCache;
  audienceDecryptionKeyCache?: AudienceDecryptionKeyCache;
  failureAccumulator?: AudienceDecryptFailureAccumulator;
}): Promise<KeyDecrypter | undefined> {
  if (params.sourceDid === undefined || params.recordsWrite.encryption === undefined) {
    return undefined;
  }

  const roleAudienceEntries = params.recordsWrite.encryption.keyEncryption.filter((entry): entry is typeof entry & {
    derivationScheme: typeof ROLE_AUDIENCE_DERIVATION_SCHEME;
    module: string;
    rolePath: string;
  } => entry.derivationScheme === ROLE_AUDIENCE_DERIVATION_SCHEME &&
    'rolePath' in entry &&
    (params.resolvedRole === undefined || (
      entry.module === params.resolvedRole.owningModuleUri &&
      entry.rolePath === params.resolvedRole.owningModulePath
    )));

  if (roleAudienceEntries.length === 0) {
    return undefined;
  }
  const graph = params.resolvedGraph ?? await loadAgentModuleGraph({
    agent      : params.agent,
    authorDid  : params.recipientDid,
    granteeDid : params.granteeDid,
    module     : params.recordsWrite.descriptor.module,
    targetDid  : params.sourceDid,
  });
  for (const entry of roleAudienceEntries) {
    const role = params.resolvedRole ?? [...(graph.nodesByDeclaredPath.get(params.recordsWrite.descriptor.modulePath)?.rolesByRawRef.values() ?? [])]
      .find(candidate => candidate.owningModuleUri === entry.module && candidate.owningModulePath === entry.rolePath);
    if (role === undefined) {
      continue;
    }
    const contextId = getRoleAudienceContextId(role, params.recordsWrite.contextId);
    if (contextId === undefined) {
      continue;
    }

    const cachedKey = getAudienceKeyFromMemoryCache({
      audienceDecryptionKeyCache : params.audienceDecryptionKeyCache,
      sourceDid                  : params.sourceDid,
      recipientDid               : params.recipientDid,
      granteeDid                 : params.granteeDid,
      module                     : entry.module,
      contextId,
      rolePath                   : entry.rolePath,
      keyId                      : entry.keyId,
    });
    if (cachedKey !== undefined) {
      return buildAudienceContentDecrypter(cachedKey);
    }
    // Each role-audience entry is one decryption route; its observations are scoped so the
    // final error can aggregate per-route outcomes conservatively.
    params.failureAccumulator?.beginRoute(`${entry.module}:${entry.rolePath}`);
    const hydratedKey = await hydrateAudienceKey({
      agent                      : params.agent,
      sourceDid                  : params.sourceDid,
      recipientDid               : params.recipientDid,
      granteeDid                 : params.granteeDid,
      delegatedGrant             : params.delegatedGrant,
      delegateDecryptionKeyCache : params.delegateDecryptionKeyCache,
      failureAccumulator         : params.failureAccumulator,
      module                     : entry.module,
      contextId,
      rolePath                   : entry.rolePath,
      keyId                      : entry.keyId,
      preferDelivery             : params.preferDelivery,
    });
    params.failureAccumulator?.endRoute();
    if (hydratedKey !== undefined) {
      putAudienceKeyInMemoryCache({
        audienceDecryptionKeyCache : params.audienceDecryptionKeyCache,
        entry                      : hydratedKey,
        granteeDid                 : params.granteeDid,
      });
      return buildAudienceContentDecrypter(hydratedKey);
    }
  }

  return undefined;
}

function buildAudienceContentDecrypter(entry: AudienceDecryptionKeyEntry): KeyDecrypter {
  return buildFixedPrivateKeyDecrypter({
    derivationScheme : ROLE_AUDIENCE_DERIVATION_SCHEME,
    keyId            : entry.keyMaterial.keyId,
    privateKeyJwk    : entry.keyMaterial.privateKeyJwk,
    publicKeyJwk     : entry.keyMaterial.publicKeyJwk,
  });
}

export async function resolveAudienceDecryptionKey(params: {
  agent: EnboxPlatformAgent;
  sourceDid: string;
  recipientDid: string;
  module: string;
  contextId: string;
  rolePath: string;
  keyId: string;
  granteeDid?: string;
  delegatedGrant?: DataEncodedRecordsWriteMessage;
  delegateDecryptionKeyCache?: DelegateDecryptionKeyCache;
  audienceDecryptionKeyCache?: AudienceDecryptionKeyCache;
}): Promise<AudienceDecryptionKeyEntry | undefined> {
  const cached = getAudienceKeyFromMemoryCache(params);
  if (cached !== undefined) {
    return cached;
  }

  const hydrated = await hydrateAudienceKey(params);
  if (hydrated !== undefined) {
    putAudienceKeyInMemoryCache({
      audienceDecryptionKeyCache : params.audienceDecryptionKeyCache,
      entry                      : hydrated,
      granteeDid                 : params.granteeDid,
    });
    return hydrated;
  }

  return undefined;
}

async function hydrateAudienceKey(params: HydrateAudienceKeyParams): Promise<AudienceDecryptionKeyEntry | undefined> {
  let audienceLookup: { record?: AudienceRecordCandidate; remote: RemoteReadOutcome; replyStatusCode: number };
  try {
    audienceLookup = await fetchAudienceRecord({
      agent     : params.agent,
      authorDid : params.granteeDid ?? params.recipientDid,
      contextId : params.contextId,
      keyId     : params.keyId,
      module    : params.module,
      rolePath  : params.rolePath,
      sourceDid : params.sourceDid,
    });
  } catch (error) {
    recordFailedLookup(params, 'audience', error);
    return undefined;
  }
  const audienceRecord = audienceLookup.record;
  if (audienceRecord === undefined) {
    await classifyMissingAudienceRecord(params, audienceLookup);
    return undefined;
  }

  if (params.preferDelivery === true) {
    const deliveredKey = await hydrateAudienceKeyFromDeliveryMessages(params, audienceRecord);
    if (deliveredKey !== undefined) {
      return deliveredKey;
    }
  }

  const sealedKey = await hydrateAudienceKeyFromSeal(params, audienceRecord);
  if (sealedKey !== undefined) {
    return sealedKey;
  }

  return params.preferDelivery === true
    ? undefined
    : hydrateAudienceKeyFromDeliveryMessages(params, audienceRecord);
}

async function hydrateAudienceKeyFromDeliveryMessages(
  params: HydrateAudienceKeyParams,
  audienceRecord: AudienceRecordCandidate,
): Promise<AudienceDecryptionKeyEntry | undefined> {
  let deliveryReadActor: AudienceDeliveryReadActor;
  let deliveryLookup: { messages: EncodedRecordsWriteMessage[]; remote: RemoteReadOutcome; replyStatusCode: number };
  try {
    deliveryReadActor = await getAudienceDeliveryReadActor(params);
    deliveryLookup = await queryAudienceDeliveryMessagesDetailed(params, deliveryReadActor);
  } catch (error) {
    recordFailedLookup(params, '$encryption/delivery', error);
    return undefined;
  }
  const deliveryMessages = deliveryLookup.messages;
  if (deliveryMessages.length === 0) {
    await classifyMissingDeliveries(params, deliveryLookup);
    return undefined;
  }

  const deliveryDecrypters = await buildAudienceDeliveryDecrypters({
    agent                      : params.agent,
    recipientDid               : params.recipientDid,
    granteeDid                 : params.granteeDid,
    delegateDecryptionKeyCache : params.delegateDecryptionKeyCache,
    module                     : params.module,
    rolePath                   : params.rolePath,
  });
  if (deliveryDecrypters.length === 0) {
    return undefined;
  }

  return hydrateAudienceKeyFromDeliveries({
    audienceRecord,
    deliveryDecrypters,
    deliveryMessages,
    deliveryReadActor,
    params,
  });
}

/**
 * Records a lookup that failed outright (a thrown local/remote request) as unverifiable: a failed
 * lookup is never evidence of absence, and diagnostic classification must not throw.
 */
function recordFailedLookup(params: HydrateAudienceKeyParams, lookupName: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  logger.log(`AgentDwnApi: ${lookupName} lookup for role-audience key '${params.keyId}' failed: ${message}`);
  params.failureAccumulator?.record(
    'remote-unverifiable',
    `the ${lookupName} lookup for role-audience key '${params.keyId}' failed (${message}); absence cannot be asserted.`
  );
}

/**
 * Whether the local DWN is authoritative for `sourceDid` — the DID is one of this agent's locally
 * managed tenants. For a foreign tenant, a read-through that never consulted the remote
 * (`'skipped'`: no resolvable endpoint) leaves only a possibly-stale local replica, so emptiness
 * under it cannot be asserted as absence.
 */
async function isLocallyManagedTenant(agent: EnboxPlatformAgent, didUri: string): Promise<boolean> {
  try {
    return await agent.did.get({ didUri }) !== undefined;
  } catch {
    return false;
  }
}

/** Whether an empty lookup's absence is authoritative: the remote answered, or none was needed because the source tenant is locally managed. */
async function isAbsenceAuthoritative(params: HydrateAudienceKeyParams, remote: RemoteReadOutcome): Promise<boolean> {
  if (remote === 'failed') {
    return false;
  }
  if (remote === 'skipped') {
    return isLocallyManagedTenant(params.agent, params.sourceDid);
  }
  return true;
}

/**
 * Classifies an absent audience record for the record's role-audience key. A failed lookup — a
 * non-200 reply, an unreachable remote, or an unconsulted foreign tenant — is never evidence of
 * absence; only an authoritative 200-empty result is probed against the tuple's current audience to
 * distinguish a superseded/purged audience from an unknown failure.
 */
async function classifyMissingAudienceRecord(
  params: HydrateAudienceKeyParams,
  lookup: { remote: RemoteReadOutcome; replyStatusCode: number },
): Promise<void> {
  const accumulator = params.failureAccumulator;
  if (accumulator === undefined) {
    return;
  }

  if (lookup.replyStatusCode !== 200) {
    accumulator.record(
      'remote-unverifiable',
      `the audience lookup for role-audience key '${params.keyId}' did not return an authoritative result ` +
      `(status ${lookup.replyStatusCode}); absence cannot be asserted.`
    );
    return;
  }

  if (!await isAbsenceAuthoritative(params, lookup.remote)) {
    accumulator.record(
      'remote-unverifiable',
      `no audience record for role-audience key '${params.keyId}' is visible locally and the source tenant's ` +
      `remote DWN could not be consulted; absence cannot be asserted.`
    );
    return;
  }

  await recordSupersededAudienceIfCurrentDiffers(params, accumulator);
}

/**
 * Classifies an empty delivery lookup for the record's role-audience key. A failed lookup — a
 * non-200 reply, an unreachable remote, or an unconsulted foreign tenant — is never evidence of
 * absence; a missing delivery is only asserted from an authoritative 200-empty result, then probed
 * against the tuple's current audience in case the record's key was superseded. A delegated actor's
 * empty result is structural (the DWN visibility-filters delivery records for delegates) and is
 * never classified as a missing delivery.
 */
async function classifyMissingDeliveries(
  params: HydrateAudienceKeyParams,
  lookup: { remote: RemoteReadOutcome; replyStatusCode: number },
): Promise<void> {
  const accumulator = params.failureAccumulator;
  if (accumulator === undefined) {
    return;
  }

  if (lookup.replyStatusCode !== 200) {
    accumulator.record(
      'remote-unverifiable',
      `the $encryption/delivery lookup for role-audience key '${params.keyId}' did not return an authoritative ` +
      `result (status ${lookup.replyStatusCode}); absence cannot be asserted.`
    );
    return;
  }

  if (!await isAbsenceAuthoritative(params, lookup.remote)) {
    accumulator.record(
      'remote-unverifiable',
      `no $encryption/delivery record wrapping role-audience key '${params.keyId}' to '${params.recipientDid}' ` +
      `is visible locally and the source tenant's remote DWN could not be consulted; absence cannot be asserted.`
    );
    return;
  }

  if (!deliveryAbsenceIsAuthoritative(params)) {
    accumulator.note(
      `The delivery lookup ran under a delegated actor context whose results are visibility-filtered; ` +
      `the empty result is not evidence of non-delivery.`
    );
    return;
  }

  accumulator.record(
    'delivery-missing',
    `no $encryption/delivery record wraps role-audience key '${params.keyId}' of ` +
    `(${params.module}, ${params.rolePath}, '${params.contextId}') to '${params.recipientDid}'.`
  );
  await recordSupersededAudienceIfCurrentDiffers(params, accumulator);
}

/**
 * Whether the delivery query's actor context authoritatively enumerates the recipient's delivery
 * records — no grantee (the recipient itself, which always sees its own deliveries, including the
 * tenant), or a grantee acting as the addressed recipient. Any other delegated context is
 * visibility-filtered, so an empty result under it is structural rather than proof of absence.
 */
function deliveryAbsenceIsAuthoritative(params: HydrateAudienceKeyParams): boolean {
  return params.granteeDid === undefined || params.granteeDid === params.recipientDid;
}

/**
 * Resolves the tuple's CURRENT audience key via the projected audience query (no `keyId` tag) and
 * records `'audience-superseded'` when it differs from the key the record is wrapped to. Runs only
 * on the already-failing path, and only when cause detection is active. A failing probe never
 * throws — it records the failure as unverifiable so a diagnostic cannot mask the primary error.
 */
async function recordSupersededAudienceIfCurrentDiffers(
  params: HydrateAudienceKeyParams,
  accumulator: AudienceDecryptFailureAccumulator,
): Promise<void> {
  let currentKeyId: string | undefined;
  try {
    currentKeyId = await probeCurrentAudienceKeyId(params);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.log(`AgentDwnApi: current-audience probe for role-audience key '${params.keyId}' failed: ${message}`);
    accumulator.record(
      'remote-unverifiable',
      `the current-audience probe for (${params.module}, ${params.rolePath}, '${params.contextId}') failed ` +
      `(${message}); superseded-ness cannot be asserted.`
    );
    return;
  }

  if (currentKeyId !== undefined && currentKeyId !== params.keyId) {
    accumulator.record(
      'audience-superseded',
      `the record is wrapped to role-audience key '${params.keyId}' but the tuple's current audience key is ` +
      `'${currentKeyId}'; delivering the current key cannot open it — the record must be re-encrypted to the current audience.`
    );
  }
}

/**
 * Queries the source tenant for the CURRENT audience record of one (module, rolePath, contextId)
 * tuple. Omitting the `keyId` tag keeps the query inside the DWN's current-audience projection, so
 * at most the tuple's current record is returned. Visibility still applies: an actor who cannot
 * enumerate the tuple's audience records observes nothing and no cause is recorded.
 */
async function probeCurrentAudienceKeyId(params: HydrateAudienceKeyParams): Promise<string | undefined> {
  const { reply } = await processDwnRequestWithRemoteFallback(params.agent, {
    author        : params.granteeDid ?? params.recipientDid,
    target        : params.sourceDid,
    messageType   : DwnInterface.RecordsQuery,
    messageParams : {
      filter: {
        module     : params.module,
        modulePath : ENCRYPTION_CONTROL_AUDIENCE_PATH,
        tags       : {
          module    : params.module,
          rolePath  : params.rolePath,
          contextId : params.contextId,
        },
      },
    },
  }, hasRecordsQueryEntries);

  if (reply.status.code !== 200 || reply.entries === undefined || reply.entries.length === 0) {
    return undefined;
  }

  const currentAudienceMessage = reply.entries[0] as RecordsWriteMessage;
  const keyId = currentAudienceMessage.descriptor.tags?.keyId;
  return typeof keyId === 'string' ? keyId : undefined;
}

async function hydrateAudienceKeyFromSeal(
  params: HydrateAudienceKeyParams,
  audienceRecord: AudienceRecordCandidate,
): Promise<AudienceDecryptionKeyEntry | undefined> {
  try {
    return await tryUnsealAudienceKey({
      ...params,
      audiencePayload: audienceRecord.payload,
    });
  } catch (error) {
    logger.log(
      `AgentDwnApi: skipped audience seal '${audienceRecord.message.recordId}' while resolving role-audience key: ` +
      `${error instanceof Error ? error.message : String(error)}`
    );
  }

  return undefined;
}

/** One exact audience tuple (module, rolePath, contextId, keyId) and the recipient whose deliveries are queried. */
export type QueryAudienceDeliveryMessagesParams = {
  agent: EnboxPlatformAgent;
  sourceDid: string;
  recipientDid: string;
  module: string;
  rolePath: string;
  contextId: string;
  keyId: string;
};

/**
 * Detailed variant of {@link queryAudienceDeliveryMessages} that also surfaces the
 * {@link RemoteReadOutcome} of the read-through and the selected reply's status code, so an
 * authoritative 200-empty result can be told apart from an unreachable remote or a failed lookup.
 */
export async function queryAudienceDeliveryMessagesDetailed(
  params: QueryAudienceDeliveryMessagesParams,
  deliveryReadActor: AudienceDeliveryReadActor,
): Promise<{ messages: EncodedRecordsWriteMessage[]; remote: RemoteReadOutcome; replyStatusCode: number }> {
  const { response, remote } = await processDwnReadThroughDetailed({
    process : params.agent.processDwnRequest.bind(params.agent),
    send    : params.agent.sendDwnRequest.bind(params.agent),
  }, {
    author        : deliveryReadActor.authorDid,
    granteeDid    : deliveryReadActor.granteeDid,
    target        : params.sourceDid,
    messageType   : DwnInterface.RecordsQuery,
    messageParams : {
      delegatedGrant : deliveryReadActor.delegatedGrant,
      filter         : {
        recipient  : params.recipientDid,
        module     : params.module,
        modulePath : ENCRYPTION_CONTROL_DELIVERY_PATH,
        tags       : {
          module    : params.module,
          rolePath  : params.rolePath,
          contextId : params.contextId,
          keyId     : params.keyId,
        },
      },
    },
  }, hasRecordsQueryEntries);

  const reply = response.reply;
  if (reply.status.code !== 200 || reply.entries === undefined || reply.entries.length === 0) {
    return { messages: [], remote, replyStatusCode: reply.status.code };
  }
  return { messages: reply.entries as EncodedRecordsWriteMessage[], remote, replyStatusCode: reply.status.code };
}

/**
 * Queries the source tenant for `$encryption/delivery` records wrapping ONE exact audience tuple
 * (module, rolePath, contextId, keyId) to `recipientDid` — matching on `keyId` distinguishes a
 * current-key delivery from a stale one. Results are visibility-filtered for non-tenant actors:
 * an empty result under a delegate actor is structural, not evidence of non-delivery.
 */
export async function queryAudienceDeliveryMessages(
  params: QueryAudienceDeliveryMessagesParams,
  deliveryReadActor: AudienceDeliveryReadActor,
): Promise<EncodedRecordsWriteMessage[]> {
  return (await queryAudienceDeliveryMessagesDetailed(params, deliveryReadActor)).messages;
}

/**
 * Whether a stored `$encryption/delivery` message's encryption envelope wraps its payload to
 * `keyId` — the recipient wrap target set by {@link createAudienceDeliveryRecord}.
 */
export function audienceDeliveryWrapsKeyId(message: RecordsWriteMessage, keyId: string): boolean {
  return message.encryption?.keyEncryption.some((entry): boolean => entry.keyId === keyId) === true;
}

/**
 * Whether a record is the encryption-control record at `modulePath` tagged for the given
 * audience context — the read-side projection of the tag shape written when audience and
 * delivery records are created.
 */
export function isEncryptionControlRecordFor(
  message: RecordsWriteMessage,
  modulePath: string,
  audience: { module: string; rolePath: string; contextId: string },
): boolean {
  const tags = message.descriptor.tags;
  return message.descriptor.module === audience.module
    && message.descriptor.modulePath === modulePath
    && tags?.module === audience.module
    && tags.rolePath === audience.rolePath
    && tags.contextId === audience.contextId
    && typeof tags.keyId === 'string';
}

async function hydrateAudienceKeyFromDeliveries(input: {
  audienceRecord: AudienceRecordCandidate;
  deliveryDecrypters: KeyDecrypter[];
  deliveryMessages: EncodedRecordsWriteMessage[];
  deliveryReadActor: AudienceDeliveryReadActor;
  params: HydrateAudienceKeyParams;
}): Promise<AudienceDecryptionKeyEntry | undefined> {
  for (const deliveryMessage of input.deliveryMessages) {
    const hydrated = await hydrateAudienceKeyFromDelivery({
      audienceRecord     : input.audienceRecord,
      deliveryDecrypters : input.deliveryDecrypters,
      deliveryMessage,
      deliveryReadActor  : input.deliveryReadActor,
      params             : input.params,
    });
    if (hydrated !== undefined) {
      return hydrated;
    }
  }

  return undefined;
}

async function hydrateAudienceKeyFromDelivery(input: {
  audienceRecord: AudienceRecordCandidate;
  deliveryDecrypters: KeyDecrypter[];
  deliveryMessage: EncodedRecordsWriteMessage;
  deliveryReadActor: AudienceDeliveryReadActor;
  params: HydrateAudienceKeyParams;
}): Promise<AudienceDecryptionKeyEntry | undefined> {
  const { audienceRecord, deliveryDecrypters, deliveryMessage, deliveryReadActor, params } = input;
  const encryptedData = await getAudienceDeliveryEncryptedData(
    params.agent, deliveryReadActor, params.sourceDid, deliveryMessage,
  );
  if (encryptedData === undefined) {
    return undefined;
  }

  for (const decrypter of deliveryDecrypters) {
    try {
      return await decryptAudienceDelivery({
        audienceRecord,
        decrypter,
        deliveryMessage,
        deliveryReadActor,
        encryptedData,
        params,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof AudienceRoleNotHeldError) {
        params.failureAccumulator?.record('role-not-held', `audience delivery '${deliveryMessage.recordId}' was rejected: ${message}`);
      } else if (error instanceof AudienceRoleUnverifiableError) {
        params.failureAccumulator?.record('remote-unverifiable', `audience delivery '${deliveryMessage.recordId}' could not be verified: ${message}`);
      } else {
        params.failureAccumulator?.note(`Skipped audience delivery '${deliveryMessage.recordId}': ${message}`);
      }
      logger.log(
        `AgentDwnApi: skipped audience delivery '${deliveryMessage.recordId}' while resolving role-audience key: ${message}`
      );
    }
  }

  return undefined;
}

async function decryptAudienceDelivery(input: {
  audienceRecord: AudienceRecordCandidate;
  decrypter: KeyDecrypter;
  deliveryMessage: EncodedRecordsWriteMessage;
  deliveryReadActor: AudienceDeliveryReadActor;
  encryptedData: Uint8Array;
  params: HydrateAudienceKeyParams;
}): Promise<AudienceDecryptionKeyEntry> {
  const { audienceRecord, decrypter, deliveryMessage, encryptedData, params } = input;
  const decryptedStream = await Records.decrypt(
    deliveryMessage,
    decrypter,
    DataStream.fromBytes(encryptedData),
  );
  const payload = Encoder.bytesToObject(await DataStream.toBytes(decryptedStream)) as EncryptionControlDeliveryPayload;
  await verifyAudienceKeyPayload({
    agent             : params.agent,
    audiencePayload   : audienceRecord.payload,
    deliveryMessage,
    deliveryReadActor : input.deliveryReadActor,
    payload,
    sourceDid         : params.sourceDid,
    recipientDid      : params.recipientDid,
    module            : params.module,
    contextId         : params.contextId,
    rolePath          : params.rolePath,
    keyId             : params.keyId,
  });

  return {
    contextId    : payload.contextId,
    keyMaterial  : payload.keyMaterial,
    module       : payload.module,
    recipientDid : params.recipientDid,
    rolePath     : payload.rolePath,
    sourceDid    : params.sourceDid,
  };
}

/** Select a grant that authorizes both role verification and the existing role-key disclosure policy. */
async function getAudienceDeliveryReadActor(params: {
  agent: EnboxPlatformAgent;
  recipientDid: string;
  module: string;
  rolePath: string;
  contextId: string;
  granteeDid?: string;
  delegatedGrant?: DataEncodedRecordsWriteMessage;
}): Promise<AudienceDeliveryReadActor> {
  if (params.granteeDid === undefined || params.granteeDid === params.recipientDid) {
    return { authorDid: params.recipientDid };
  }

  let delegatedGrant = params.delegatedGrant;
  const scope = delegatedGrant === undefined ? undefined : DwnPermissionGrant.parse(delegatedGrant).scope;
  const contextId = params.contextId === '' ? undefined : params.contextId;
  if (scope?.module !== params.module || scope.interface !== 'Records' || scope.method !== 'Read' ||
      !PermissionScopeMatcher.matches(scope, { module: params.module, modulePath: params.rolePath, contextId }) ||
      !isGrantKeyEligibleRecordsScope(scope)) {
    const permission = await params.agent.permissions.getPermissionForRequest({
      connectedDid : params.recipientDid,
      delegateDid  : params.granteeDid,
      messageType  : DwnInterface.RecordsRead,
      module       : params.module,
      // Context-bound key custody is not supported. Select an approved module/role-path grant.
      modulePath   : params.rolePath,
      delegate     : true,
    });
    delegatedGrant = permission.message;
  }
  return { authorDid: params.recipientDid, delegatedGrant, granteeDid: params.granteeDid };
}

async function getAudienceDeliveryEncryptedData(
  agent: EnboxPlatformAgent,
  actor: AudienceDeliveryReadActor,
  sourceDid: string,
  deliveryMessage: EncodedRecordsWriteMessage,
): Promise<Uint8Array | undefined> {
  return readRecordDataWithRemoteFallback({
    agent,
    authorDid      : actor.authorDid,
    delegatedGrant : actor.delegatedGrant,
    encodedData    : deliveryMessage.encodedData,
    granteeDid     : actor.granteeDid,
    recordId       : deliveryMessage.recordId,
    targetDid      : sourceDid,
  });
}

async function buildAudienceDeliveryDecrypters(params: {
  agent: EnboxPlatformAgent;
  recipientDid: string;
  module: string;
  rolePath: string;
  granteeDid?: string;
  delegateDecryptionKeyCache?: DelegateDecryptionKeyCache;
}): Promise<KeyDecrypter[]> {
  const decrypters: KeyDecrypter[] = [];
  const decrypter = await buildRecipientModulePathDecrypter({
    ...params,
    modulePath: params.rolePath,
  });
  if (decrypter !== undefined) {
    decrypters.push(decrypter);
  }

  return decrypters;
}

/**
 * Returns whether the actor can derive the tenant role-path private key that opens audience seals.
 */
export async function hasAudienceSealCoverage(params: {
  agent: EnboxPlatformAgent;
  sourceDid: string;
  module: string;
  rolePath: string;
  granteeDid?: string;
  delegateDecryptionKeyCache?: DelegateDecryptionKeyCache;
}): Promise<boolean> {
  try {
    const sealingPrivateKey = await getRecipientModulePathPrivateKey({
      agent                      : params.agent,
      delegateDecryptionKeyCache : params.delegateDecryptionKeyCache,
      derivationPath             : getScopeDerivationPath(params.module, params.rolePath),
      granteeDid                 : params.granteeDid,
      module                     : params.module,
      modulePath                 : params.rolePath,
      recipientDid               : params.sourceDid,
    });
    return sealingPrivateKey !== undefined;
  } catch {
    return false;
  }
}

async function buildRecipientModulePathDecrypter(params: {
  agent: EnboxPlatformAgent;
  recipientDid: string;
  module: string;
  modulePath: string;
  granteeDid?: string;
  delegateDecryptionKeyCache?: DelegateDecryptionKeyCache;
}): Promise<KeyDecrypter | undefined> {
  const derivationPath = getScopeDerivationPath(params.module, params.modulePath);
  const privateKeyJwk = await getRecipientModulePathPrivateKey({
    ...params,
    derivationPath,
  });
  if (privateKeyJwk === undefined) {
    return undefined;
  }

  const publicKeyJwk = await X25519.getPublicKey({ key: privateKeyJwk }) as PublicKeyJwk;
  return buildFixedPrivateKeyDecrypter({
    derivationScheme : KeyDerivationScheme.ModulePath,
    keyId            : await Encryption.getKeyId(publicKeyJwk),
    privateKeyJwk,
    publicKeyJwk,
  });
}

async function getRecipientModulePathPrivateKey(params: {
  agent: EnboxPlatformAgent;
  recipientDid: string;
  module: string;
  modulePath: string;
  derivationPath: string[];
  granteeDid?: string;
  delegateDecryptionKeyCache?: DelegateDecryptionKeyCache;
}): Promise<PrivateKeyJwk | undefined> {
  if (params.granteeDid === undefined || params.recipientDid === params.granteeDid) {
    const { keyUri } = await getEncryptionKeyInfo(params.agent, params.recipientDid);
    const privateKeyBytes = await params.agent.keyManager.derivePrivateKeyBytes({
      keyUri,
      derivationPath: params.derivationPath,
    });
    return X25519.bytesToPrivateKey({ privateKeyBytes }) as Promise<PrivateKeyJwk>;
  }

  const cacheKey = `ddk~${params.granteeDid}`;
  let delegateKeys = params.delegateDecryptionKeyCache?.get(cacheKey) ?? [];
  let coveringKey = findCoveringDelegateKey(delegateKeys, params.recipientDid, params.module, params.modulePath);

  if (coveringKey === undefined && params.delegateDecryptionKeyCache?.set !== undefined) {
    const hydratedKeys = await resolveGrantKeyRecords({
      agent      : params.agent,
      grantorDid : params.recipientDid,
      granteeDid : params.granteeDid,
      module     : params.module,
      modulePath : params.modulePath,
    });
    delegateKeys = mergeDelegateDecryptionKeys(delegateKeys, hydratedKeys);
    params.delegateDecryptionKeyCache.set(cacheKey, delegateKeys);
    coveringKey = findCoveringDelegateKey(delegateKeys, params.recipientDid, params.module, params.modulePath);
  }

  if (coveringKey === undefined) {
    return undefined;
  }

  const privateKeyBytes = await Records.derivePrivateKey(coveringKey.derivedPrivateKey, params.derivationPath);
  return X25519.bytesToPrivateKey({ privateKeyBytes }) as Promise<PrivateKeyJwk>;
}

async function tryUnsealAudienceKey(params: {
  agent: EnboxPlatformAgent;
  sourceDid: string;
  recipientDid: string;
  module: string;
  rolePath: string;
  contextId: string;
  keyId: string;
  audiencePayload: EncryptionControlAudiencePayload;
  granteeDid?: string;
  delegateDecryptionKeyCache?: DelegateDecryptionKeyCache;
}): Promise<AudienceDecryptionKeyEntry | undefined> {
  if (params.recipientDid !== params.sourceDid && params.granteeDid === undefined) {
    return undefined;
  }

  const sealingPrivateKey = await getRecipientModulePathPrivateKey({
    agent                      : params.agent,
    delegateDecryptionKeyCache : params.delegateDecryptionKeyCache,
    derivationPath             : getScopeDerivationPath(params.module, params.rolePath),
    granteeDid                 : params.granteeDid,
    module                     : params.module,
    modulePath                 : params.rolePath,
    recipientDid               : params.sourceDid,
  });
  if (sealingPrivateKey === undefined) {
    return undefined;
  }

  const keyMaterial = await unsealAudienceKey({
    payload: params.audiencePayload,
    sealingPrivateKey,
  });

  return {
    contextId    : params.contextId,
    keyMaterial,
    module       : params.module,
    recipientDid : params.recipientDid,
    rolePath     : params.rolePath,
    sourceDid    : params.sourceDid,
  };
}

async function fetchAudienceRecord(params: {
  agent: EnboxPlatformAgent;
  authorDid: string;
  sourceDid: string;
  module: string;
  rolePath: string;
  contextId: string;
  keyId: string;
}): Promise<{ record?: AudienceRecordCandidate; remote: RemoteReadOutcome; replyStatusCode: number }> {
  const { response, remote } = await processDwnReadThroughDetailed({
    process : params.agent.processDwnRequest.bind(params.agent),
    send    : params.agent.sendDwnRequest.bind(params.agent),
  }, {
    author        : params.authorDid,
    target        : params.sourceDid,
    messageType   : DwnInterface.RecordsQuery,
    messageParams : {
      filter: {
        module     : params.module,
        modulePath : ENCRYPTION_CONTROL_AUDIENCE_PATH,
        tags       : {
          module    : params.module,
          rolePath  : params.rolePath,
          contextId : params.contextId,
          keyId     : params.keyId,
        },
      },
    },
  }, hasRecordsQueryEntries);

  const reply = response.reply;
  const replyStatusCode = reply.status.code;
  if (replyStatusCode !== 200 || reply.entries === undefined || reply.entries.length === 0) {
    return { remote, replyStatusCode };
  }

  for (const entry of reply.entries) {
    const audienceMessage = entry as EncodedRecordsWriteMessage;
    const dataBytes = await getAudienceRecordData(
      params.agent,
      params.authorDid,
      params.sourceDid,
      audienceMessage,
    );
    if (dataBytes === undefined) {
      continue;
    }

    const payload = Encoder.bytesToObject(dataBytes) as EncryptionControlAudiencePayload;
    if (audiencePayloadMatches(payload, audienceMessage, params)) {
      return { record: { message: audienceMessage, payload }, remote, replyStatusCode };
    }
  }

  return { remote, replyStatusCode };
}

async function getAudienceRecordData(
  agent: EnboxPlatformAgent,
  authorDid: string,
  sourceDid: string,
  audienceMessage: RecordsWriteMessage & { encodedData?: string },
): Promise<Uint8Array | undefined> {
  return readRecordDataWithRemoteFallback({
    agent,
    authorDid,
    encodedData : audienceMessage.encodedData,
    recordId    : audienceMessage.recordId,
    targetDid   : sourceDid,
  });
}

function audiencePayloadMatches(payload: EncryptionControlAudiencePayload, audienceMessage: RecordsWriteMessage, expected: {
  module: string;
  rolePath: string;
  contextId: string;
  keyId: string;
}): boolean {
  const tags = audienceMessage.descriptor.tags ?? {};
  return payload.module === expected.module &&
    payload.rolePath === expected.rolePath &&
    payload.contextId === expected.contextId &&
    payload.keyId === expected.keyId &&
    payload.module === tags.module &&
    payload.rolePath === tags.rolePath &&
    payload.contextId === tags.contextId &&
    payload.keyId === tags.keyId &&
    isObject(payload.publicKeyJwk) &&
    isObject(payload.sealedPrivateKey);
}

async function verifyAudienceKeyPayload(params: {
  agent: EnboxPlatformAgent;
  payload: EncryptionControlDeliveryPayload;
  audiencePayload: EncryptionControlAudiencePayload;
  deliveryMessage: RecordsWriteMessage;
  deliveryReadActor: AudienceDeliveryReadActor;
  sourceDid: string;
  recipientDid: string;
  module: string;
  contextId: string;
  rolePath: string;
  keyId: string;
}): Promise<void> {
  const { payload, deliveryMessage } = params;
  const tags = deliveryMessage.descriptor.tags ?? {};

  assertAudienceKeyPayload(payload);
  const keyMaterial = payload.keyMaterial;

  if (deliveryMessage.descriptor.recipient !== params.recipientDid ||
      payload.module !== tags.module ||
      payload.rolePath !== tags.rolePath ||
      payload.contextId !== tags.contextId ||
      keyMaterial.keyId !== tags.keyId ||
      payload.module !== params.module ||
      payload.contextId !== params.contextId ||
      payload.rolePath !== params.rolePath ||
      keyMaterial.keyId !== params.keyId) {
    throw new Error('audience delivery payload does not match record tags.');
  }

  await verifyAudienceKeyMaterial({
    keyMaterial,
    payload: {
      contextId : params.contextId,
      keyId     : params.keyId,
      module    : params.module,
      rolePath  : params.rolePath,
    },
    publicKeyJwk: params.audiencePayload.publicKeyJwk,
  });
  await verifyAudienceKeyRecipientAuthority(params);
}

function assertAudienceKeyPayload(payload: unknown): asserts payload is EncryptionControlDeliveryPayload {
  if (!isObject(payload) ||
      typeof payload.module !== 'string' ||
      typeof payload.contextId !== 'string' ||
      typeof payload.rolePath !== 'string' ||
      typeof payload.keyId !== 'string' ||
      !isRoleAudienceKeyMaterial(payload.keyMaterial)) {
    throw new Error('audience delivery payload is malformed.');
  }
}

function assertGrantKeyPayload(payload: unknown): asserts payload is GrantKeyPayload {
  if (!isObject(payload) ||
      typeof payload.grantId !== 'string' ||
      !isObject(payload.scope) ||
      payload.scope.scheme !== KeyDerivationScheme.ModulePath ||
      typeof payload.scope.module !== 'string' ||
      (payload.scope.modulePath !== undefined && typeof payload.scope.modulePath !== 'string') ||
      !isModulePathKeyMaterial(payload.keyMaterial)) {
    throw new Error('grantKey payload is malformed.');
  }
}

function isModulePathKeyMaterial(value: unknown): value is X25519ModulePathKeyMaterial {
  if (!isX25519KeyMaterial(value) || value.derivationScheme !== KeyDerivationScheme.ModulePath) {
    return false;
  }

  return Array.isArray(value.derivationPath) &&
    value.derivationPath.every((segment): boolean => typeof segment === 'string');
}

function isRoleAudienceKeyMaterial(value: unknown): value is RoleAudienceKeyMaterial {
  return isX25519KeyMaterial(value) &&
    value.derivationScheme === ROLE_AUDIENCE_DERIVATION_SCHEME;
}

function isX25519KeyMaterial(value: unknown): value is Record<string, unknown> & X25519KeyMaterialBase {
  return isObject(value) &&
    value.algorithm === KeyAgreementAlgorithm.X25519HkdfSha256A256Kw &&
    typeof value.derivationScheme === 'string' &&
    typeof value.keyId === 'string' &&
    isObject(value.publicKeyJwk) &&
    isObject(value.privateKeyJwk);
}

async function verifyAudienceKeyRoleAssignment(params: {
  agent: EnboxPlatformAgent;
  deliveryReadActor: AudienceDeliveryReadActor;
  sourceDid: string;
  recipientDid: string;
  module: string;
  contextId: string;
  rolePath: string;
}): Promise<void> {
  const contextIdPrefix = params.contextId === '' ? undefined : params.contextId;

  let roleLookup: { response: DwnResponse<DwnInterface.RecordsQuery>; remote: RemoteReadOutcome };
  try {
    roleLookup = await processDwnReadThroughDetailed({
      process : params.agent.processDwnRequest.bind(params.agent),
      send    : params.agent.sendDwnRequest.bind(params.agent),
    }, {
      author        : params.deliveryReadActor.authorDid,
      granteeDid    : params.deliveryReadActor.granteeDid,
      target        : params.sourceDid,
      messageType   : DwnInterface.RecordsQuery,
      messageParams : {
        delegatedGrant : params.deliveryReadActor.delegatedGrant,
        filter         : {
          ...(contextIdPrefix === undefined ? {} : { contextId: contextIdPrefix }),
          recipient  : params.recipientDid,
          module     : params.module,
          modulePath : params.rolePath,
        },
      },
    }, hasRecordsQueryEntries);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new AudienceRoleUnverifiableError(`the role lookup failed (${message})`);
  }

  const { response, remote } = roleLookup;
  const reply = response.reply;
  // A failed lookup is not evidence of absence: role-not-held may only be asserted from an
  // authoritative 200 reply. A non-200 reply (e.g. a 401/500 local reply on a tenant with no
  // remote endpoint to fall through to) means the role simply could not be verified.
  if (reply.status.code !== 200) {
    throw new AudienceRoleUnverifiableError();
  }

  const entries = reply.entries ?? [];
  const hasRoleRecord = entries.some((entry): boolean => {
    const roleRecord = entry as RecordsWriteMessage;
    return roleRecord.descriptor.recipient === params.recipientDid &&
      roleRecord.descriptor.module === params.module &&
      roleRecord.descriptor.modulePath === params.rolePath &&
      matchesContextIdPrefix(roleRecord.contextId, contextIdPrefix);
  });

  if (!hasRoleRecord) {
    // A role record absent from the local projection is only evidence of revocation when the
    // lookup was authoritative: the remote answered, or none was needed because the source
    // tenant is locally managed. An unreachable remote — or a foreign tenant whose remote was
    // never consulted — must never launder into role-not-held.
    if (remote === 'failed') {
      throw new AudienceRoleUnverifiableError();
    }
    if (remote === 'skipped' && !await isLocallyManagedTenant(params.agent, params.sourceDid)) {
      throw new AudienceRoleUnverifiableError();
    }
    throw new AudienceRoleNotHeldError();
  }
}

async function verifyAudienceKeyRecipientAuthority(params: {
  agent: EnboxPlatformAgent;
  audiencePayload: EncryptionControlAudiencePayload;
  deliveryReadActor: AudienceDeliveryReadActor;
  deliveryMessage: RecordsWriteMessage;
  sourceDid: string;
  recipientDid: string;
  module: string;
  contextId: string;
  rolePath: string;
}): Promise<void> {
  const tags = params.deliveryMessage.descriptor.tags ?? {};
  const recipientAuthority = tags.recipientAuthority;

  if (recipientAuthority !== EncryptionControlDeliveryRecipientAuthority.RoleHolder) {
    throw new Error('audience delivery recipient authority is invalid.');
  }

  await verifyAudienceKeyRoleAssignment(params);
}

async function processDwnRequestWithRemoteFallback<T extends DwnInterface>(
  agent: EnboxPlatformAgent,
  request: ProcessDwnRequest<T>,
  hasUsableReply: (reply: DwnMessageReply[T]) => boolean,
): Promise<DwnResponse<T>> {
  return processDwnReadThrough({
    process : agent.processDwnRequest.bind(agent),
    send    : agent.sendDwnRequest.bind(agent),
  }, request, hasUsableReply);
}

function hasRecordsQueryEntries(reply: DwnMessageReply[DwnInterface.RecordsQuery]): boolean {
  return reply.status.code === 200 && reply.entries !== undefined && reply.entries.length > 0;
}

function hasRecordsReadData(reply: DwnMessageReply[DwnInterface.RecordsRead]): boolean {
  return reply.status.code === 200 && reply.entry?.data !== undefined;
}

async function readRecordDataWithRemoteFallback(params: {
  agent: EnboxPlatformAgent;
  authorDid: string;
  targetDid: string;
  recordId: string;
  encodedData?: string;
  granteeDid?: string;
  delegatedGrant?: DataEncodedRecordsWriteMessage;
}): Promise<Uint8Array | undefined> {
  if (params.encodedData !== undefined) {
    return Encoder.base64UrlToBytes(params.encodedData);
  }

  const { reply } = await processDwnRequestWithRemoteFallback(params.agent, {
    author        : params.authorDid,
    granteeDid    : params.granteeDid,
    target        : params.targetDid,
    messageType   : DwnInterface.RecordsRead,
    messageParams : {
      delegatedGrant : params.delegatedGrant,
      filter         : { recordId: params.recordId },
    },
  }, hasRecordsReadData);

  if (reply.status.code !== 200 || reply.entry?.data === undefined) {
    return undefined;
  }

  return DataStream.toBytes(reply.entry.data);
}

function hasModulesQueryDefinition(reply: DwnMessageReply[DwnInterface.ModulesQuery]): boolean {
  return reply.status.code === 200 && reply.entries?.[0]?.descriptor.definition !== undefined;
}

function matchesContextIdPrefix(contextId: string | undefined, contextIdPrefix: string | undefined): boolean {
  if (contextIdPrefix === undefined) {
    return true;
  }

  return contextId === contextIdPrefix || contextId?.startsWith(`${contextIdPrefix}/`) === true;
}

function isPublicKeyJwkEqual(left: unknown, right: PublicKeyJwk): boolean {
  if (!isObject(left)) {
    return false;
  }

  const rightRecord = right as Record<string, unknown>;
  return left.kty === right.kty &&
    left.crv === rightRecord.crv &&
    left.x === rightRecord.x;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getAudienceKeyFromMemoryCache(params: {
  audienceDecryptionKeyCache?: AudienceDecryptionKeyCache;
  sourceDid: string;
  recipientDid: string;
  granteeDid?: string;
  module: string;
  contextId: string;
  rolePath: string;
  keyId: string;
}): AudienceDecryptionKeyEntry | undefined {
  const cacheKey = getAudienceDecryptionKeyCacheKey(params);
  return params.audienceDecryptionKeyCache?.get(cacheKey);
}

function putAudienceKeyInMemoryCache(params: {
  audienceDecryptionKeyCache?: AudienceDecryptionKeyCache;
  entry: AudienceDecryptionKeyEntry;
  granteeDid?: string;
}): void {
  const cacheKey = getAudienceDecryptionKeyCacheKey({
    ...params.entry,
    granteeDid : params.granteeDid,
    keyId      : params.entry.keyMaterial.keyId,
  });
  params.audienceDecryptionKeyCache?.set?.(cacheKey, params.entry);
}

export function getAudienceDecryptionKeyCacheKey(input: {
  sourceDid: string;
  recipientDid: string;
  granteeDid?: string;
  module: string;
  contextId: string;
  rolePath: string;
  keyId: string;
}): string {
  return `audience-key~${Encoder.stringToBase64Url(JSON.stringify([
    input.sourceDid,
    input.recipientDid,
    input.granteeDid ?? '',
    input.module,
    input.contextId,
    input.rolePath,
    input.keyId,
  ]))}`;
}


function isGrantKeyEligibleGrant(grant: PermissionGrant): grant is PermissionGrant & {
  scope: GrantKeyEligibleRecordsScope;
} {
  return isGrantKeyEligibleRecordsScope(grant.scope);
}

async function buildGrantKeyPayloads(
  agent: EnboxPlatformAgent,
  ownerDid: string,
  grant: PermissionGrant & {
    scope: GrantKeyEligibleRecordsScope;
  },
  moduleDefinitions: Map<string, ModuleDefinition>,
): Promise<GrantKeyPayload[]> {
  const grantScope = grant.scope;
  let scopes: GrantKeyModulePathScope[];
  if (grantScope.method === DwnMethodName.Read) {
    const moduleDefinition = grantScope.modulePath === undefined
      ? undefined
      : await readModuleDefinition(agent, ownerDid, ownerDid, grantScope.module, moduleDefinitions, 'grantKey coverage');
    scopes = getGrantKeyDeliveryScopes(grantScope, moduleDefinition);
  } else {
    const moduleDefinition = await readModuleDefinition(agent, ownerDid, ownerDid, grantScope.module, moduleDefinitions, 'grantKey coverage');
    scopes = getGrantKeyDeliveryScopes(grantScope, moduleDefinition);
  }

  if (scopes.length === 0) {
    return [];
  }

  const { keyUri } = await getEncryptionKeyInfo(agent, ownerDid);
  const payloads: GrantKeyPayload[] = [];
  for (const scope of scopes) {
    payloads.push(await buildGrantKeyPayload(agent, keyUri, grant.id, scope));
  }

  return payloads;
}

async function buildGrantKeyPayload(
  agent: EnboxPlatformAgent,
  keyUri: string,
  grantId: string,
  scope: GrantKeyModulePathScope,
): Promise<GrantKeyPayload> {
  const derivationPath = getScopeDerivationPath(scope.module, scope.modulePath);
  const privateKeyBytes = await agent.keyManager.derivePrivateKeyBytes({
    keyUri,
    derivationPath,
  });
  const privateKeyJwk = await X25519.bytesToPrivateKey({ privateKeyBytes }) as PrivateKeyJwk;
  const publicKeyJwk = await X25519.getPublicKey({ key: privateKeyJwk }) as PublicKeyJwk;
  const keyId = await Encryption.getKeyId(publicKeyJwk);

  return {
    grantId,
    scope: {
      scheme : KeyDerivationScheme.ModulePath,
      module : scope.module,
      ...(scope.modulePath ? { modulePath: scope.modulePath } : {}),
    },
    keyMaterial: {
      algorithm        : KeyAgreementAlgorithm.X25519HkdfSha256A256Kw,
      derivationPath,
      derivationScheme : KeyDerivationScheme.ModulePath,
      keyId,
      privateKeyJwk,
      publicKeyJwk,
    },
  };
}

async function readModuleDefinition(
  agent: EnboxPlatformAgent,
  authorDid: string,
  targetDid: string,
  module: string,
  moduleDefinitions: Map<string, ModuleDefinition>,
  purpose: string,
): Promise<ModuleDefinition> {
  const cachedDefinition = moduleDefinitions.get(module);
  if (cachedDefinition !== undefined) {
    return cachedDefinition;
  }

  const { reply } = await processDwnRequestWithRemoteFallback(agent, {
    author        : authorDid,
    target        : targetDid,
    messageType   : DwnInterface.ModulesQuery,
    messageParams : { filter: { module } },
  }, hasModulesQueryDefinition);
  const definition = reply.entries?.[0]?.descriptor.definition;
  if (reply.status.code !== 200 || definition === undefined) {
    throw new Error(`AgentDwnApi: unable to resolve module definition '${module}' for ${purpose}.`);
  }

  moduleDefinitions.set(module, definition);
  return definition;
}

async function derivePublicKeyFromPrivateKey(
  privateKey: PrivateKeyJwk,
  derivationPath: string[],
): Promise<PublicKeyJwk> {
  const privateKeyBytes = await X25519.privateKeyToBytes({ privateKey });
  const derivedPrivateKeyBytes = await HdKey.derivePrivateKeyBytes(privateKeyBytes, derivationPath);
  const derivedPrivateKeyJwk = await X25519.bytesToPrivateKey({ privateKeyBytes: derivedPrivateKeyBytes });
  return X25519.getPublicKey({ key: derivedPrivateKeyJwk }) as Promise<PublicKeyJwk>;
}

function getScopeDerivationPath(module: string, modulePath?: string): string[] {
  return [
    KeyDerivationScheme.ModulePath,
    module,
    ...(modulePath ? modulePath.split('/') : []),
  ];
}

function findCoveringDelegateKey(
  allKeys: DelegateDecryptionKeyEntry[] | undefined,
  grantorDid: string,
  module: string,
  modulePath: string | undefined,
): DelegateDecryptionKeyEntry | undefined {
  if (allKeys === undefined) {
    return undefined;
  }

  const keysForModule = allKeys.filter((key) => key.grantorDid === grantorDid && key.module === module);

  if (modulePath !== undefined) {
    const exactKey = keysForModule.find(
      (key) => key.scope.kind === 'modulePath' && key.scope.modulePath === modulePath
    );
    if (exactKey !== undefined) {
      return exactKey;
    }

    const ancestorKey = keysForModule
      .filter((key): key is DelegateDecryptionKeyEntry & {
        scope: { kind: 'modulePath'; modulePath: string }
      } =>
        key.scope.kind === 'modulePath' &&
        modulePath.startsWith(key.scope.modulePath + '/')
      )
      .sort((a, b): number => b.scope.modulePath.length - a.scope.modulePath.length)[0];
    if (ancestorKey !== undefined) {
      return ancestorKey;
    }
  }

  return keysForModule.find((key) => key.scope.kind === 'module');
}

function mergeDelegateDecryptionKeys(
  existingKeys: DelegateDecryptionKeyEntry[],
  newKeys: DelegateDecryptionKeyEntry[],
): DelegateDecryptionKeyEntry[] {
  const merged = new Map<string, DelegateDecryptionKeyEntry>();
  for (const key of existingKeys) {
    merged.set(getDelegateDecryptionKeyCacheKey(key), key);
  }
  for (const key of newKeys) {
    merged.set(getDelegateDecryptionKeyCacheKey(key), key);
  }
  return [...merged.values()];
}

function getDelegateDecryptionKeyCacheKey(key: DelegateDecryptionKeyEntry): string {
  return key.scope.kind === 'module'
    ? `${key.grantorDid}~${key.module}~module`
    : `${key.grantorDid}~${key.module}~modulePath~${key.scope.modulePath}`;
}

type ResolveGrantKeyRecordsParams = {
  agent: EnboxPlatformAgent;
  grantorDid: string;
  granteeDid: string;
  module: string;
  modulePath?: string;
  failureAccumulator?: AudienceDecryptFailureAccumulator;
};

type ResolveGrantKeyRecordParams = ResolveGrantKeyRecordsParams & {
  grantKeyMessage: RecordsWriteMessage & { encodedData?: string };
  granteeDecrypter: KeyDecrypter;
  granteeWrappedGrantKeyRecipient: WrappedGrantKeyRecipient;
};

async function resolveGrantKeyRecords(params: ResolveGrantKeyRecordsParams): Promise<DelegateDecryptionKeyEntry[]> {
  const { reply } = await processDwnRequestWithRemoteFallback(params.agent, {
    author        : params.granteeDid,
    target        : params.grantorDid,
    messageType   : DwnInterface.RecordsQuery,
    messageParams : {
      filter: {
        recipient : params.granteeDid,
        module    : EncryptionModule.uri,
        tags      : { module: params.module },
      },
    },
  }, hasRecordsQueryEntries);

  if (reply.status.code !== 200 || reply.entries === undefined || reply.entries.length === 0) {
    return [];
  }

  const granteeKeyInfo = await getEncryptionKeyInfo(params.agent, params.granteeDid);
  const granteeWrappedGrantKeyRecipient: WrappedGrantKeyRecipient = {
    keyUri    : granteeKeyInfo.keyUri,
    rootKeyId : await Encryption.getKeyId(granteeKeyInfo.publicKeyJwk),
  };
  const granteeDecrypter = buildKmsDecryptCallback(
    params.agent,
    granteeKeyInfo.keyId,
    granteeKeyInfo.keyUri,
    KeyDerivationScheme.ModulePath,
  );
  const resolvedKeys: DelegateDecryptionKeyEntry[] = [];
  const targetMismatches: WrappedGrantKeyTargetMismatchError[] = [];

  for (const entry of reply.entries) {
    const grantKeyMessage = entry as RecordsWriteMessage & { encodedData?: string };
    try {
      const resolvedKey = await resolveGrantKeyRecord({
        ...params,
        grantKeyMessage,
        granteeDecrypter,
        granteeWrappedGrantKeyRecipient,
      });
      if (resolvedKey !== undefined) {
        resolvedKeys.push(resolvedKey);
      }
    } catch (error) {
      collectGrantKeyRecordResolutionError(error, grantKeyMessage, targetMismatches, params.failureAccumulator);
    }
  }

  if (resolvedKeys.length === 0 && targetMismatches.length > 0) {
    throw targetMismatches[0];
  }

  return resolvedKeys;
}

async function resolveGrantKeyRecord(params: ResolveGrantKeyRecordParams): Promise<DelegateDecryptionKeyEntry | undefined> {
  const { grantKeyMessage } = params;
  if (Message.getAuthor(grantKeyMessage) !== params.grantorDid) {
    return undefined;
  }

  if (grantKeyMessage.descriptor.modulePath !== EncryptionModule.grantKeyPath &&
      grantKeyMessage.descriptor.modulePath !== EncryptionModule.wrappedGrantKeyPath) {
    return undefined;
  }

  const encryptedData = await getGrantKeyEncryptedData(params.agent, params.granteeDid, params.grantorDid, grantKeyMessage);
  if (encryptedData === undefined) {
    return undefined;
  }

  const payload = await readGrantKeyPayload(params, encryptedData);
  const grant = await readPermissionGrant(params.agent, params.granteeDid, params.grantorDid, payload.grantId);
  await verifyPermissionGrantActive(params.agent, params.granteeDid, params.grantorDid, grant);

  await verifyGrantKeyPayload({
    agent      : params.agent,
    payload,
    grant,
    grantKeyMessage,
    grantorDid : params.grantorDid,
    granteeDid : params.granteeDid,
    module     : params.module,
    modulePath : params.modulePath,
  });

  return buildDelegateDecryptionKeyEntry(params.grantorDid, payload);
}

async function readGrantKeyPayload(
  params: ResolveGrantKeyRecordParams,
  encryptedData: Uint8Array,
): Promise<GrantKeyPayload> {
  const { grantKeyMessage } = params;
  if (grantKeyMessage.descriptor.modulePath === EncryptionModule.grantKeyPath) {
    if (grantKeyMessage.encryption === undefined) {
      throw new Error('AgentDwnApi: encrypted grantKey record is missing its encryption envelope.');
    }
    return decryptGrantKeyPayload(grantKeyMessage, params.granteeDecrypter, encryptedData);
  }

  if (grantKeyMessage.encryption !== undefined) {
    throw new Error('AgentDwnApi: wrappedGrantKey record has unexpected DWN encryption metadata.');
  }
  return unwrapGrantKeyPayload(params.agent, params.granteeWrappedGrantKeyRecipient, encryptedData);
}

function buildDelegateDecryptionKeyEntry(grantorDid: string, payload: GrantKeyPayload): DelegateDecryptionKeyEntry {
  return {
    grantorDid,
    module : payload.scope.module,
    scope  : payload.scope.modulePath === undefined
      ? { kind: 'module' }
      : { kind: 'modulePath', modulePath: payload.scope.modulePath },
    derivedPrivateKey: {
      rootKeyId         : payload.keyMaterial.keyId,
      keyId             : payload.keyMaterial.keyId,
      derivationScheme  : KeyDerivationScheme.ModulePath,
      derivationPath    : payload.keyMaterial.derivationPath,
      derivedPrivateKey : payload.keyMaterial.privateKeyJwk,
    },
  };
}

function collectGrantKeyRecordResolutionError(
  error: unknown,
  grantKeyMessage: RecordsWriteMessage,
  targetMismatches: WrappedGrantKeyTargetMismatchError[],
  failureAccumulator?: AudienceDecryptFailureAccumulator,
): void {
  if (error instanceof WrappedGrantKeyTargetMismatchError) {
    targetMismatches.push(error);
  }

  const message = error instanceof Error ? error.message : String(error);
  failureAccumulator?.note(`Skipped grantKey '${grantKeyMessage.recordId}': ${message}`);
  logger.log(
    `AgentDwnApi: skipped grantKey '${grantKeyMessage.recordId}' while resolving delegate decryption key: ${message}`
  );
}

async function decryptGrantKeyPayload(
  grantKeyMessage: RecordsWriteMessage,
  granteeDecrypter: KeyDecrypter,
  encryptedData: Uint8Array,
): Promise<GrantKeyPayload> {
  const decryptedStream = await Records.decrypt(
    grantKeyMessage,
    granteeDecrypter,
    DataStream.fromBytes(encryptedData),
  );
  return Encoder.bytesToObject(await DataStream.toBytes(decryptedStream)) as GrantKeyPayload;
}

async function unwrapGrantKeyPayload(
  agent: EnboxPlatformAgent,
  recipient: WrappedGrantKeyRecipient,
  envelopeBytes: Uint8Array,
): Promise<GrantKeyPayload> {
  const envelope = Encoder.bytesToObject(envelopeBytes);
  assertWrappedGrantKeyEnvelope(envelope);

  if (envelope.keyEncryption.keyId !== recipient.rootKeyId) {
    throw new WrappedGrantKeyTargetMismatchError(envelope.keyEncryption.keyId, recipient.rootKeyId);
  }

  const dataEncryptionKey = await agent.keyManager.unwrapContentKey({
    keyUri             : recipient.keyUri,
    derivationPath     : [],
    encryptedKey       : Encoder.base64UrlToBytes(envelope.keyEncryption.encryptedKey),
    ephemeralPublicKey : envelope.keyEncryption.ephemeralPublicKey,
  });
  const plaintext = await Encryption.decrypt(
    envelope.contentEncryption.algorithm,
    dataEncryptionKey,
    Encoder.base64UrlToBytes(envelope.contentEncryption.initializationVector),
    Encoder.base64UrlToBytes(envelope.ciphertext),
  );

  return Encoder.bytesToObject(plaintext) as GrantKeyPayload;
}

async function getGrantKeyEncryptedData(
  agent: EnboxPlatformAgent,
  granteeDid: string,
  grantorDid: string,
  grantKeyMessage: RecordsWriteMessage & { encodedData?: string },
): Promise<Uint8Array | undefined> {
  return readRecordDataWithRemoteFallback({
    agent,
    authorDid   : granteeDid,
    encodedData : grantKeyMessage.encodedData,
    recordId    : grantKeyMessage.recordId,
    targetDid   : grantorDid,
  });
}

async function readPermissionGrant(
  agent: EnboxPlatformAgent,
  granteeDid: string,
  grantorDid: string,
  grantId: string,
): Promise<PermissionGrant> {
  const { reply } = await processDwnRequestWithRemoteFallback(agent, {
    author        : granteeDid,
    target        : grantorDid,
    messageType   : DwnInterface.RecordsRead,
    messageParams : { filter: { recordId: grantId } },
  }, hasRecordsReadData);

  if (reply.status.code !== 200 || reply.entry?.recordsWrite === undefined || reply.entry.data === undefined) {
    throw new Error(`AgentDwnApi: unable to read permission grant '${grantId}'.`);
  }

  const grantData = await DataStream.toBytes(reply.entry.data);
  return DwnPermissionGrant.parse({
    ...reply.entry.recordsWrite,
    encodedData: Encoder.bytesToBase64Url(grantData),
  } as DataEncodedRecordsWriteMessage);
}

async function verifyPermissionGrantActive(
  agent: EnboxPlatformAgent,
  granteeDid: string,
  grantorDid: string,
  grant: PermissionGrant,
): Promise<void> {
  const now = Time.getCurrentTimestamp();
  if (now < grant.dateGranted || now >= grant.dateExpires) {
    throw new Error('grantKey references an inactive permission grant.');
  }

  const revoked = await agent.permissions.isGrantRevoked({
    author        : granteeDid,
    target        : grantorDid,
    grantRecordId : grant.id,
  });
  if (revoked) {
    throw new Error('grantKey references a revoked permission grant.');
  }
}

async function verifyGrantKeyPayload(params: {
  agent: EnboxPlatformAgent;
  payload: GrantKeyPayload;
  grant: PermissionGrant;
  grantKeyMessage: RecordsWriteMessage;
  grantorDid: string;
  granteeDid: string;
  module: string;
  modulePath?: string;
}): Promise<void> {
  const { payload, grant, grantKeyMessage } = params;
  const tags = grantKeyMessage.descriptor.tags ?? {};

  assertGrantKeyPayload(payload);

  if (payload.grantId !== tags.grantId ||
      payload.scope.module !== tags.module ||
      payload.keyMaterial.keyId !== tags.keyId ||
      payload.scope.modulePath !== tags.modulePath) {
    throw new Error('grantKey payload does not match record tags.');
  }

  if (grant.id !== payload.grantId ||
      grant.grantor !== params.grantorDid ||
      grant.grantee !== params.granteeDid ||
      !await grantScopeCoversPayload(params.agent, params.granteeDid, params.grantorDid, grant, payload)) {
    throw new Error('grantKey payload is not covered by the referenced grant.');
  }

  if (payload.scope.scheme !== KeyDerivationScheme.ModulePath ||
      payload.scope.module !== params.module ||
      !scopeCoversRecord(payload.scope, params.module, params.modulePath)) {
    throw new Error('grantKey scope does not cover encrypted record.');
  }

  const expectedDerivationPath = getScopeDerivationPath(payload.scope.module, payload.scope.modulePath);
  if (!arrayEquals(payload.keyMaterial.derivationPath, expectedDerivationPath)) {
    throw new Error('grantKey derivationPath does not match scope.');
  }

  const publicKeyId = await Encryption.getKeyId(payload.keyMaterial.publicKeyJwk);
  const publicKeyFromPrivate = await X25519.getPublicKey({ key: payload.keyMaterial.privateKeyJwk }) as PublicKeyJwk;
  const privateKeyId = await Encryption.getKeyId(publicKeyFromPrivate);
  if (payload.keyMaterial.keyId !== publicKeyId || payload.keyMaterial.keyId !== privateKeyId) {
    throw new Error('grantKey keyId does not match delivered key material.');
  }
}

async function grantScopeCoversPayload(
  agent: EnboxPlatformAgent,
  requesterDid: string,
  ownerDid: string,
  grant: PermissionGrant,
  payload: GrantKeyPayload,
): Promise<boolean> {
  if (!isGrantKeyEligibleGrant(grant)) {
    return false;
  }

  if (grantKeyScopeCoversDeliveredScope({
    grantScope     : grant.scope,
    deliveredScope : payload.scope,
  })) {
    return true;
  }

  if (payload.scope.modulePath === undefined) {
    return false;
  }

  const moduleDefinition = await readModuleDefinition(agent, requesterDid, ownerDid, grant.scope.module, new Map(), 'grantKey coverage');
  return grantKeyScopeCoversDeliveredScope({
    grantScope     : grant.scope,
    deliveredScope : payload.scope,
    moduleDefinition,
  });
}

function scopeCoversRecord(scope: GrantKeyModulePathScope, module: string, modulePath: string | undefined): boolean {
  if (scope.module !== module) {
    return false;
  }

  if (scope.modulePath === undefined) {
    return true;
  }

  return modulePath !== undefined && isBoundaryAwareSubtree(scope.modulePath, modulePath);
}

function isBoundaryAwareSubtree(scopePath: string, candidatePath: string): boolean {
  return candidatePath === scopePath || candidatePath.startsWith(scopePath + '/');
}

function arrayEquals(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}
