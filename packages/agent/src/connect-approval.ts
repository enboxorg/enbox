/**
 * Enbox Connect approval ceremony.
 *
 * The single wallet-side approval ceremony shared by every connect transport
 * (relay/QR/deep-link, popup postMessage): delegate minting or pre-supplied
 * delegate validation, per-module preparation (install or encryption
 * upgrade with fail-closed remote verification — see
 * `./connect-module-preparation.ts`), permission grant creation with scope
 * guards and session metadata, durable grantKey delivery for encrypted read
 * and role-based write scopes, and per-grant contextId-scoped revocation grants.
 *
 * The ceremony is transport-agnostic — no envelope, relay, or postMessage
 * code lives here. {@link executeConnectApproval} returns the
 * `ConnectApproval` shape that the `@enbox/connect` kernel seals into a
 * response envelope (`ConnectProvider.sealApprovedResponse`) for whichever
 * channel carried the request.
 */

import type { EnboxPlatformAgent } from './types/agent.js';
import type { ModuleRuleSet } from '@enbox/dwn-sdk-js';
import type { PrivateKeyJwk } from '@enbox/crypto';
import type { BearerDid, PortableDid } from '@enbox/dids';
import type {
  ConnectApproval,
  ConnectClientMetadata,
  ConnectPermissionRequest,
  ConnectRequest,
  PreparedOwnerAuthenticationProof,
  SessionRevocation,
} from '@enbox/connect';
import type { ConnectSessionMetadata, ConnectSessionTransport, DwnDataEncodedRecordsWriteMessage, DwnModuleDefinition, DwnPermissionScope } from './types/dwn.js';

import { Ed25519 } from '@enbox/crypto';
import { assertConnectPermissionRequests, assertExpectedProviderDid, randomToken } from '@enbox/connect';
import { Convert, logger, nowMs, timed } from '@enbox/common';
import { Did, DidJwk } from '@enbox/dids';
import {
  DwnInterfaceName,
  DwnMethodName,
  FilterUtility,
  isGrantKeyEligibleRecordsScope,
  Modules,
  PermissionsModule,
  Time,
  walkModuleRuleSets,
} from '@enbox/dwn-sdk-js';

import { AgentPermissionsApi } from './permissions-api.js';
import { createGrantKeyRecordsForGrants } from './dwn-encryption.js';
import { mapConcurrent } from './utils.js';
import { assertVerifiedConnectRequesterOrigin, prepareConnectAuthenticationProof } from './connect-authentication.js';
import { isMessagesPermissionScope, isRecordPermissionScope } from './dwn-type-guards.js';
import { prepareModule, resolveConnectModulePreparationPlan } from './connect-module-preparation.js';
import { resolveConnectDelegateEncryptionKeyInfo, resolveConnectDwnEndpointUrls } from './connect-network.js';

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/**
 * Maximum concurrent endpoints (or local grant creations) used by the connect
 * approval ceremony. Every remote fan-out sends sequentially per endpoint so a
 * hanging endpoint holds at most one slot and never starves healthy endpoints.
 */
const CONNECT_FANOUT_CONCURRENCY = 8;

/**
 * Per-request abort budget applied to required DWN-endpoint `sendDwnRequest`
 * calls during the connect flow (module verification/configure, permission
 * grants, and encrypted `grantKey` records). The HttpDwnRpcClient's default
 * per-attempt timeout is 30 s with 3 retries (~120 s worst-case per request) —
 * that scales unacceptably when bounded fan-out has to wait for every settled
 * task. With this budget, an unhealthy / cold endpoint short-circuits the
 * retry loop within a few seconds (AbortError is non-retryable), keeping
 * the user-visible "Authorizing…" wait bounded even when one of N DWN
 * endpoints is misbehaving.
 *
 * Required permission-grant and `grantKey` fan-outs combine this with
 * {@link CONNECT_PERMISSION_GRANT_BATCH_TIMEOUT_MS} and quorum tail grace.
 * Best-effort revocation fan-out uses {@link CONNECT_REVOCATION_FANOUT_TIMEOUT_MS}
 * and quorum tail grace because sync delivers missed copies eventually.
 */
const CONNECT_REQUEST_TIMEOUT_MS = 10_000;

/**
 * Whole-batch budget for required permission-grant and `grantKey` delivery.
 * Records are sent sequentially per endpoint because a DWN serializes writes
 * for the same tenant. This bound prevents a consistently slow endpoint from
 * extending approval time once individual requests have started succeeding.
 */
const CONNECT_PERMISSION_GRANT_BATCH_TIMEOUT_MS = 20_000;

/**
 * Tail grace window applied after every item in a multi-endpoint fan-out has
 * been accepted by at least one endpoint. Healthy secondary endpoints finish
 * within this window, while a hung or cold endpoint is aborted promptly instead
 * of stalling interactive approval for the full per-request or batch budget.
 */
const CONNECT_QUORUM_TAIL_GRACE_MS = 1_500;

/**
 * Whole-batch budget for best-effort revocation-grant fan-out. Revocation
 * grants are stored locally and replicated by live sync, so slow endpoints
 * should not hold approval open for the full required delivery budget.
 */
const CONNECT_REVOCATION_FANOUT_TIMEOUT_MS = 5_000;

/** Log namespace used for wallet-side connect critical-path timings. */
const CONNECT_PERF_LOG_PREFIX = '[connect.perf]';

/**
 * Default lifetime for app delegate grants created by a connect approval.
 *
 * This is a hard grant expiry. Clients can renew an existing delegate through
 * a refresh approval before or after the grants expire.
 */
export const CONNECT_SESSION_DEFAULT_TTL_SECONDS = 60 * 60;

/** Maximum lifetime a wallet will stamp onto connect session grants. */
export const CONNECT_SESSION_MAX_TTL_SECONDS = 90 * 24 * 60 * 60;

const CONNECT_SESSION_METADATA_LIMITS = {
  id            : 128,
  applicationId : 512,
  appName       : 128,
  appIcon       : 2048,
  origin        : 512,
  userAgent     : 512,
  platform      : 128,
  language      : 64,
  languages     : 16,
  timezone      : 128,
} as const;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Options for {@link createConnectSessionMetadata}. */
export type CreateConnectSessionMetadataOptions = {
  id?: string;
  applicationId?: string;
  appName?: string;
  appIcon?: string;
  clientMetadata?: ConnectClientMetadata;
  transport?: ConnectSessionTransport;
  ttlSeconds?: number;
};

/**
 * The approved connect request fields consumed by the ceremony. A kernel
 * {@link ConnectRequest} (as returned by `ConnectProvider.openRequest`) is
 * assignable to this shape.
 */
export type ConnectApprovalRequest = (Pick<
  ConnectRequest,
  | 'appName'
  | 'appIcon'
  | 'applicationId'
  | 'clientMetadata'
  | 'permissionRequests'
  | 'requestedSessionTtlSeconds'
  | 'delegateDid'
  | 'expectedProviderDid'
> & { authentication?: undefined; requestType?: 'connect' | 'refresh' }) | ConnectRequest;

/** A user-visible phase of the connect approval ceremony. */
export type ConnectApprovalProgressPhase =
  | 'delegate'
  | 'modules'
  | 'permission-grants'
  | 'grant-keys'
  | 'revocations';

/** Progress notification emitted when the approval ceremony enters a new phase. */
export type ConnectApprovalProgress = Readonly<{
  phase: ConnectApprovalProgressPhase;
}>;

/** Parameters for {@link executeConnectApproval}. */
export type ExecuteConnectApprovalParams = {
  /** The agent used for DWN operations and key management. */
  agent: EnboxPlatformAgent;

  /** The wallet owner's DID that is granting access. */
  providerDid: string;

  /** The approved connect request. */
  request: ConnectApprovalRequest;

  /** Transport recorded in the grant session metadata. */
  transport: ConnectSessionTransport;

  /**
   * Origin verified by the popup transport. The original request remains the
   * authentication-proof input; only stored session metadata uses this origin.
   */
  verifiedRequesterOrigin?: string;

  /**
   * Provider-selected session lifetime in seconds. When present, this wins
   * over the requester's advisory `requestedSessionTtlSeconds`.
   */
  approvedSessionTtlSeconds?: number;

  /**
   * Requested module URIs whose authored definitions the owner explicitly
   * approved replacing. Unsafe URI, requester-key, and owner-key conflicts
   * remain fail-closed.
   */
  approvedModuleOverrides?: readonly string[];

  /**
   * Synchronous observer notified as the ceremony enters each major phase.
   * Observer failures are isolated and cannot fail or interrupt approval.
   */
  onProgress?: (progress: ConnectApprovalProgress) => void;
};

/**
 * Result of {@link executeConnectApproval}: the kernel `ConnectApproval`
 * shape plus the response signing DID minted during the ceremony.
 */
export type ConnectApprovalResult = ConnectApproval & {
  /**
   * The DID that signs the connect response JWT: the minted delegate for
   * wallet-minted sessions, or a fresh `did:jwk` when the request supplied
   * its own delegate DID. Pass as `signer` to the kernel's
   * `ConnectProvider.sealApprovedResponse`.
   */
  responseSigner: BearerDid;
};

// ---------------------------------------------------------------------------
// Session metadata
// ---------------------------------------------------------------------------

function boundedSessionString(value: string | undefined, maxLength: number): string | undefined {
  if (typeof value !== 'string' || value.length === 0) {
    return undefined;
  }
  return value.slice(0, maxLength);
}

function boundedSessionStringArray(values: string[] | undefined): string[] | undefined {
  if (!Array.isArray(values)) {
    return undefined;
  }

  const bounded = values
    .filter((value) => typeof value === 'string' && value.length > 0)
    .slice(0, CONNECT_SESSION_METADATA_LIMITS.languages)
    .map((value) => value.slice(0, CONNECT_SESSION_METADATA_LIMITS.language));

  return bounded.length > 0 ? bounded : undefined;
}

/**
 * Builds the bounded {@link ConnectSessionMetadata} stamped onto every grant
 * created by a connect approval. All requester-supplied display fields are
 * length-limited so a hostile request cannot bloat grant records.
 */
export function createConnectSessionMetadata(
  options: CreateConnectSessionMetadataOptions = {},
): ConnectSessionMetadata {
  const createdAt = Time.getCurrentTimestamp();
  const expiresAt = Time.createOffsetTimestamp({
    seconds: options.ttlSeconds ?? CONNECT_SESSION_DEFAULT_TTL_SECONDS,
  }, createdAt);
  const clientMetadata = options.clientMetadata ?? {};
  const applicationId = boundedSessionString(options.applicationId, CONNECT_SESSION_METADATA_LIMITS.applicationId);
  const appName = boundedSessionString(options.appName, CONNECT_SESSION_METADATA_LIMITS.appName);
  const appIcon = boundedSessionString(options.appIcon, CONNECT_SESSION_METADATA_LIMITS.appIcon);
  const origin = boundedSessionString(clientMetadata.origin, CONNECT_SESSION_METADATA_LIMITS.origin);
  const userAgent = boundedSessionString(clientMetadata.userAgent, CONNECT_SESSION_METADATA_LIMITS.userAgent);
  const platform = boundedSessionString(clientMetadata.platform, CONNECT_SESSION_METADATA_LIMITS.platform);
  const language = boundedSessionString(clientMetadata.language, CONNECT_SESSION_METADATA_LIMITS.language);
  const languages = boundedSessionStringArray(clientMetadata.languages);
  const timezone = boundedSessionString(clientMetadata.timezone, CONNECT_SESSION_METADATA_LIMITS.timezone);

  return {
    id: boundedSessionString(options.id, CONNECT_SESSION_METADATA_LIMITS.id) ?? randomToken(),
    createdAt,
    expiresAt,
    ...(applicationId ? { applicationId } : {}),
    ...(appName ? { appName } : {}),
    ...(appIcon ? { appIcon } : {}),
    ...(origin ? { origin } : {}),
    ...(userAgent ? { userAgent } : {}),
    ...(platform ? { platform } : {}),
    ...(language ? { language } : {}),
    ...(languages ? { languages } : {}),
    ...(timezone ? { timezone } : {}),
    ...(options.transport ? { transport: options.transport } : {}),
  };
}

function resolveSessionTtlSeconds(params: {
  approvedSessionTtlSeconds?: number;
  requestedSessionTtlSeconds?: number;
}): number {
  const sessionTtlSeconds = params.approvedSessionTtlSeconds ?? params.requestedSessionTtlSeconds;
  if (sessionTtlSeconds === undefined) {
    return CONNECT_SESSION_DEFAULT_TTL_SECONDS;
  }

  const wholeSeconds = Math.floor(sessionTtlSeconds);
  const source = params.approvedSessionTtlSeconds === undefined ? 'requested' : 'approved';

  if (!Number.isFinite(sessionTtlSeconds) || wholeSeconds <= 0) {
    throw new Error(`Connect ${source}SessionTtlSeconds must resolve to at least one whole second.`);
  }

  return Math.min(
    wholeSeconds,
    CONNECT_SESSION_MAX_TTL_SECONDS,
  );
}

// ---------------------------------------------------------------------------
// Scope guards and request validation
// ---------------------------------------------------------------------------

function assertConnectGrantScope(scope: DwnPermissionScope): void {
  if (isRecordPermissionScope(scope)) {
    const method = scope.method as DwnMethodName;
    if (
      method === DwnMethodName.Query ||
      method === DwnMethodName.Subscribe ||
      method === DwnMethodName.Count
    ) {
      throw new Error(
        `Records.${method} grants are not supported by connect; request Records.Read instead.`
      );
    }
    return;
  }

  if (scope.interface === DwnInterfaceName.Modules && scope.method === DwnMethodName.Configure) {
    throw new Error(
      'Modules.Configure cannot be delegated through connect; the wallet configures modules during approval.'
    );
  }
}

function writeScopeCoversRolePath(moduleDefinition: DwnModuleDefinition, scopeModulePath?: string): boolean {
  let coversRolePath = false;
  walkModuleRuleSets(moduleDefinition.structure as ModuleRuleSet, (modulePath, ruleSet): boolean | void => {
    if (
      ruleSet.$role === true &&
      (scopeModulePath === undefined || FilterUtility.matchesSubtree(scopeModulePath, modulePath))
    ) {
      coversRolePath = true;
      return false;
    }
  });
  return coversRolePath;
}

function permissionRequestRequiresGrantKeys(permissionRequest: ConnectPermissionRequest): boolean {
  if (!Modules.requiresKeyAgreement(permissionRequest.moduleDefinition)) {
    return false;
  }

  return permissionRequest.permissionScopes.some((scope): boolean => {
    if (!isGrantKeyEligibleRecordsScope(scope)) {
      return false;
    }

    return scope.method === DwnMethodName.Read ||
      writeScopeCoversRolePath(permissionRequest.moduleDefinition, scope.modulePath);
  });
}

function validatePermissionRequestModuleUris(permissionRequests: ConnectPermissionRequest[]): void {
  for (const { moduleDefinition, permissionScopes } of permissionRequests) {
    const grantsMatchModuleUri = permissionScopes.every(
      scope => 'module' in scope && scope.module === moduleDefinition.module
    );
    if (!grantsMatchModuleUri) {
      throw new Error('All permission scopes must match the module URI they are provided with.');
    }
  }
}

function validatePermissionRequestGrantScopes(permissionRequests: ConnectPermissionRequest[]): void {
  for (const { permissionScopes } of permissionRequests) {
    for (const scope of permissionScopes) {
      assertConnectGrantScope(scope);
    }
  }
}

/**
 * Orders module preparation so that a module's in-batch composition
 * dependencies are prepared before it.
 *
 * A composing module declares its dependencies via `uses` (e.g. a board
 * module uses a membership module for a `membership:participant` role). The DWN `ModulesConfigure`
 * handler rejects a configure whose `uses` targets are not yet installed for
 * the tenant, so preparing every requested module in a single flat
 * concurrent fan-out races a composing module against its dependency: on a
 * fresh identity the dependent's configure can land before its `uses` target
 * is installed, get rejected, and fail the fail-closed remote convergence
 * check — aborting the whole connect.
 *
 * This returns dependency "levels": every request in a level has all of its
 * in-batch `uses` targets in an earlier level, and requests within a level are
 * independent and may be prepared concurrently. Callers prepare one level at a
 * time, awaiting each before starting the next.
 *
 * `uses` targets that are not part of this batch are ignored — installing them
 * is the caller's responsibility and they must already exist on the owner's
 * DWNs. Cycles (which the DWN would reject anyway) are broken by emitting the
 * remaining requests as a final level rather than looping forever, preserving
 * the previous best-effort behavior for that degenerate case.
 */
export function orderPermissionRequestsByUsesDependencies(
  permissionRequests: ConnectPermissionRequest[],
): ConnectPermissionRequest[][] {
  const inBatchModuleUris = new Set(
    permissionRequests.map((request) => request.moduleDefinition.module),
  );

  const inBatchDependenciesOf = (request: ConnectPermissionRequest): string[] => {
    const uses = request.moduleDefinition.uses ?? {};
    return Object.values(uses).filter(
      (targetUri): targetUri is string =>
        typeof targetUri === 'string'
        && targetUri !== request.moduleDefinition.module
        && inBatchModuleUris.has(targetUri),
    );
  };

  const remaining = new Set(permissionRequests);
  const preparedModuleUris = new Set<string>();
  const levels: ConnectPermissionRequest[][] = [];

  while (remaining.size > 0) {
    const level = [...remaining].filter((request) =>
      inBatchDependenciesOf(request).every((targetUri) => preparedModuleUris.has(targetUri)),
    );

    if (level.length === 0) {
      // Unsatisfiable dependency or cycle: emit the rest together and let the
      // downstream fail-closed verification surface the real conflict.
      levels.push([...remaining]);
      break;
    }

    for (const request of level) {
      remaining.delete(request);
      preparedModuleUris.add(request.moduleDefinition.module);
    }
    levels.push(level);
  }

  return levels;
}

function resolvePreSuppliedDelegateDid(delegateDid: string | undefined): string | undefined {
  if (delegateDid === undefined) {
    return undefined;
  }

  const parsedDelegateDid = Did.parse(delegateDid);
  if (parsedDelegateDid === null || parsedDelegateDid.uri !== delegateDid) {
    throw new Error('Connect delegateDid must be a valid DID URI.');
  }

  return delegateDid;
}

// ---------------------------------------------------------------------------
// Delegate DID key material
// ---------------------------------------------------------------------------

/**
 * Ensures a delegate `did:jwk` PortableDid carries the X25519 private key that
 * DWN record-level encryption needs for key agreement, deriving it from the
 * DID's Ed25519 private key when absent.
 *
 * `did:jwk` exposes a single verification method, so the derived X25519 key is
 * appended to `privateKeys` (existing keys and their order are preserved) and
 * returned alongside the augmented PortableDid. The wallet mint path uses the
 * returned key as the grantee root private key for grantKey wrapping; auth's
 * pre-supplied delegate path only needs the augmented PortableDid.
 *
 * @throws Error when the PortableDid has no private keys, or none is Ed25519.
 */
export async function ensureDelegateX25519PrivateKey(
  portableDid: PortableDid,
): Promise<{ portableDid: PortableDid; x25519PrivateKey: PrivateKeyJwk }> {
  const privateKeys = [...(portableDid.privateKeys ?? [])];
  if (privateKeys.length === 0) {
    throw new Error('Delegate portable DID must include private keys.');
  }

  const edPrivateKey = privateKeys.find((key) => key.crv === 'Ed25519');
  if (edPrivateKey === undefined) {
    throw new Error('Delegate portable DID must include an Ed25519 private key.');
  }

  let x25519PrivateKey = privateKeys.find((key) => key.crv === 'X25519') as PrivateKeyJwk | undefined;
  if (x25519PrivateKey === undefined) {
    x25519PrivateKey = await Ed25519.convertPrivateKeyToX25519({
      privateKey: edPrivateKey as PrivateKeyJwk,
    }) as PrivateKeyJwk;
    privateKeys.push(x25519PrivateKey);
  }

  return { portableDid: { ...portableDid, privateKeys }, x25519PrivateKey };
}

// ---------------------------------------------------------------------------
// Permission grants
// ---------------------------------------------------------------------------

/**
 * Creates permission grants that assign the requested scopes to a delegate
 * DID, stores them locally, and delivers each grant to every owner DWN
 * endpoint. Each grant must be accepted (202 or 409) by at least one
 * endpoint; otherwise the approval fails. A complete approval can pass its
 * already-resolved endpoint snapshot to avoid repeating DID resolution.
 */
export async function createPermissionGrants(
  selectedDid: string,
  delegateDid: string,
  agent: EnboxPlatformAgent,
  scopes: DwnPermissionScope[],
  connectSession?: ConnectSessionMetadata,
  resolvedDwnEndpointUrls?: readonly string[],
): Promise<DwnDataEncodedRecordsWriteMessage[]> {
  const permissionsApi = new AgentPermissionsApi({ agent });
  const session = connectSession ?? createConnectSessionMetadata();
  const dateExpires = session.expiresAt;

  logger.log(`Creating permission grants for ${scopes.length} scopes...`);
  for (const scope of scopes) {
    assertConnectGrantScope(scope);
  }

  // Resolve before creating local grants so an unusable or unavailable DID
  // document fails the approval without leaving undeliverable grant records.
  // The complete ceremony supplies the one endpoint snapshot shared by all
  // phases; standalone callers retain the same resolve-on-demand behavior.
  const dwnEndpointUrls = resolvedDwnEndpointUrls
    ?? await resolveConnectDwnEndpointUrls(agent, selectedDid);

  const permissionGrants = await Promise.all(
    scopes.map((scope) => permissionsApi.createGrant({
      delegated      : isRecordPermissionScope(scope) || isMessagesPermissionScope(scope),
      store          : true,
      grantedTo      : delegateDid,
      scope,
      dateExpires,
      author         : selectedDid,
      connectSession : session,
    }))
  );

  // Resolve all DWN endpoints for the selected DID.  `sendDwnRequest` only
  // sends to the first reachable endpoint, but the sync engine may connect
  // to a different one and needs the grant to authenticate.  We send each
  // grant to every endpoint so that sync works regardless of which DWN the
  // agent contacts first.
  logger.log(`Sending ${permissionGrants.length} permission grants to ${dwnEndpointUrls.length} DWN endpoint(s)...`);

  const { outcomes, acceptedPerItem } = await fanOutRecordsPerEndpoint({
    agent,
    targetDid        : selectedDid,
    records          : prepareDwnRecords(permissionGrants.map((grant) => grant.message)),
    dwnEndpointUrls,
    batchTimeoutMs   : CONNECT_PERMISSION_GRANT_BATCH_TIMEOUT_MS,
    requestTimeoutMs : CONNECT_REQUEST_TIMEOUT_MS,
    itemLabel        : 'permission grant',
    collectSkipped   : true,
  });

  logNonAcceptedOutcomes(outcomes, 'Grant');

  for (let g = 0; g < permissionGrants.length; g++) {
    if (!acceptedPerItem[g]) {
      const scope = describePermissionScope(scopes[g]);
      const failures = outcomes
        .filter((outcome) => outcome.itemIndex === g && !outcome.accepted)
        .map((outcome) => `${outcome.dwnUrl} ${outcome.detail}`);
      const displayedFailures = failures.slice(0, 3).join('; ');
      const remainingFailureCount = failures.length - 3;
      const remainingFailureSummary = remainingFailureCount > 0
        ? `${displayedFailures}; ${remainingFailureCount} more endpoint(s) failed`
        : displayedFailures;
      throw new Error(
        `Could not send permission grant to any DWN endpoint: grant ${g + 1} (${scope}); ${remainingFailureSummary}`,
      );
    }
  }

  return permissionGrants.map((g) => g.message);
}

type PreparedDwnRecord = {
  rawMessage: Omit<DwnDataEncodedRecordsWriteMessage, 'encodedData'>;
  data: Uint8Array;
};

type RecordSendOutcome = {
  accepted: boolean;
  detail: string;
  dwnUrl: string;
  itemIndex: number;
  quorumSkipped?: boolean;
};

type QuorumTailController = {
  readonly signal: AbortSignal;
  markAccepted(itemIndex: number): void;
  dispose(): void;
};

function prepareDwnRecords(records: readonly DwnDataEncodedRecordsWriteMessage[]): PreparedDwnRecord[] {
  return records.map(({ encodedData, ...rawMessage }) => ({
    rawMessage,
    data: Convert.base64Url(encodedData).toUint8Array(),
  }));
}

function logNonAcceptedOutcomes(outcomes: readonly RecordSendOutcome[], label: string): void {
  for (const outcome of outcomes) {
    if (outcome.accepted) {
      continue;
    }
    if (outcome.quorumSkipped) {
      logger.log(`${label} send to ${outcome.dwnUrl} ${outcome.detail}`);
    } else {
      logger.error(`${label} send to ${outcome.dwnUrl} ${outcome.detail}`);
    }
  }
}

function classifyRecordSendFailure({
  reason,
  batchSignal,
  batchTimeoutMs,
  requestSignal,
  requestTimeoutMs,
  quorumTail,
  itemLabel,
}: {
  reason: unknown;
  batchSignal: AbortSignal;
  batchTimeoutMs: number;
  requestSignal?: AbortSignal;
  requestTimeoutMs?: number;
  quorumTail: QuorumTailController;
  itemLabel: string;
}): { detail: string; quorumSkipped: boolean } {
  if (batchSignal.aborted) {
    return {
      detail        : `${itemLabel} batch timed out after ${batchTimeoutMs}ms`,
      quorumSkipped : false,
    };
  }
  if (quorumTail.signal.aborted && reason === quorumTail.signal.reason) {
    return {
      detail        : `secondary endpoint skipped after ${CONNECT_QUORUM_TAIL_GRACE_MS}ms quorum tail grace`,
      quorumSkipped : true,
    };
  }
  if (requestSignal?.aborted && requestTimeoutMs !== undefined) {
    return {
      detail        : `${itemLabel} request timed out after ${requestTimeoutMs}ms`,
      quorumSkipped : false,
    };
  }
  return { detail: errorDetail(reason), quorumSkipped: false };
}

async function sendOneRecordToEndpoint({
  agent,
  targetDid,
  dwnUrl,
  record,
  itemIndex,
  batchSignal,
  batchTimeoutMs,
  requestTimeoutMs,
  sharedSignal,
  quorumTail,
  itemLabel,
}: {
  agent: EnboxPlatformAgent;
  targetDid: string;
  dwnUrl: string;
  record: PreparedDwnRecord;
  itemIndex: number;
  batchSignal: AbortSignal;
  batchTimeoutMs: number;
  requestTimeoutMs?: number;
  sharedSignal?: AbortSignal;
  quorumTail: QuorumTailController;
  itemLabel: string;
}): Promise<RecordSendOutcome> {
  const requestSignal = requestTimeoutMs === undefined ? undefined : AbortSignal.timeout(requestTimeoutMs);
  const signal = sharedSignal ?? AbortSignal.any([batchSignal, requestSignal!, quorumTail.signal]);
  try {
    const reply = await agent.rpc.sendDwnRequest({
      dwnUrl,
      targetDid,
      message : record.rawMessage,
      data    : new Blob([record.data as BlobPart]),
      signal,
    });
    const accepted = reply.status.code === 202 || reply.status.code === 409;
    if (accepted) {
      quorumTail.markAccepted(itemIndex);
    }
    return {
      accepted,
      detail: `returned ${reply.status.code}: ${reply.status.detail}`,
      dwnUrl,
      itemIndex,
    };
  } catch (reason) {
    const failure = classifyRecordSendFailure({
      reason,
      batchSignal,
      batchTimeoutMs,
      requestSignal,
      requestTimeoutMs,
      quorumTail,
      itemLabel,
    });
    return {
      accepted      : false,
      detail        : `failed: ${failure.detail}`,
      dwnUrl,
      itemIndex,
      quorumSkipped : failure.quorumSkipped,
    };
  }
}

async function sendRecordsToEndpoint({
  agent,
  targetDid,
  dwnUrl,
  records,
  batchSignal,
  batchTimeoutMs,
  requestTimeoutMs,
  quorumTail,
  itemLabel,
  collectSkipped,
}: {
  agent: EnboxPlatformAgent;
  targetDid: string;
  dwnUrl: string;
  records: readonly PreparedDwnRecord[];
  batchSignal: AbortSignal;
  batchTimeoutMs: number;
  requestTimeoutMs?: number;
  quorumTail: QuorumTailController;
  itemLabel: string;
  collectSkipped: boolean;
}): Promise<RecordSendOutcome[]> {
  const outcomes: RecordSendOutcome[] = [];
  const sharedSignal = requestTimeoutMs === undefined
    ? AbortSignal.any([batchSignal, quorumTail.signal])
    : undefined;

  // SQL-backed DWNs serialize same-tenant writes to assign replication
  // positions. Keep one active write per endpoint so requests do not
  // consume their timeout while queued behind sibling records, and a hanging
  // endpoint holds at most one slot.
  for (let itemIndex = 0; itemIndex < records.length; itemIndex++) {
    if (batchSignal.aborted || quorumTail.signal.aborted) {
      if (collectSkipped) {
        appendSkippedOutcomes(outcomes, itemIndex, records.length, dwnUrl, !batchSignal.aborted, itemLabel);
      }
      break;
    }

    outcomes.push(await sendOneRecordToEndpoint({ // NOSONAR: S9382 — serialize same-tenant writes per endpoint
      agent,
      targetDid,
      dwnUrl,
      record: records[itemIndex],
      itemIndex,
      batchSignal,
      batchTimeoutMs,
      requestTimeoutMs,
      sharedSignal,
      quorumTail,
      itemLabel,
    }));
  }

  return outcomes;
}

/**
 * Fans out pre-decoded DWN records across `dwnEndpointUrls` sequentially per
 * endpoint (bounded in parallel across endpoints), applying a batch deadline
 * and a short quorum tail grace once every record lands on at least one DWN.
 */
async function fanOutRecordsPerEndpoint({
  agent,
  targetDid,
  records,
  dwnEndpointUrls,
  batchTimeoutMs,
  requestTimeoutMs,
  itemLabel,
  collectSkipped,
}: {
  agent: EnboxPlatformAgent;
  targetDid: string;
  records: readonly PreparedDwnRecord[];
  dwnEndpointUrls: readonly string[];
  batchTimeoutMs: number;
  requestTimeoutMs?: number;
  itemLabel: string;
  collectSkipped: boolean;
}): Promise<{ outcomes: RecordSendOutcome[]; acceptedPerItem: boolean[] }> {
  const acceptedPerItem = new Array<boolean>(records.length).fill(false);
  if (records.length === 0 || dwnEndpointUrls.length === 0) {
    return { outcomes: [], acceptedPerItem };
  }

  const batchSignal = AbortSignal.timeout(batchTimeoutMs);
  const quorumTail = createQuorumTailController(records.length, dwnEndpointUrls.length);
  let outcomesByEndpoint: RecordSendOutcome[][];
  try {
    outcomesByEndpoint = await mapConcurrent(
      dwnEndpointUrls,
      CONNECT_FANOUT_CONCURRENCY,
      (dwnUrl): Promise<RecordSendOutcome[]> => sendRecordsToEndpoint({
        agent,
        targetDid,
        dwnUrl,
        records,
        batchSignal,
        batchTimeoutMs,
        requestTimeoutMs,
        quorumTail,
        itemLabel,
        collectSkipped,
      }),
    );
  } finally {
    quorumTail.dispose();
  }

  const outcomes = outcomesByEndpoint.flat();
  for (const outcome of outcomes) {
    if (outcome.accepted) {
      acceptedPerItem[outcome.itemIndex] = true;
    }
  }
  return { outcomes, acceptedPerItem };
}

/**
 * Coordinates a bounded grace period once every item in a multi-endpoint
 * fan-out has been accepted by at least one endpoint.
 */
function createQuorumTailController(
  itemCount: number,
  endpointCount: number,
): QuorumTailController {
  const controller = new AbortController();
  const accepted = new Array<boolean>(itemCount).fill(false);
  let acceptedCount = 0;
  let disposed = false;
  let tailTimer: ReturnType<typeof setTimeout> | undefined;

  return {
    signal: controller.signal,
    markAccepted(itemIndex: number): void {
      if (disposed || endpointCount <= 1 || accepted[itemIndex]) {
        return;
      }
      accepted[itemIndex] = true;
      acceptedCount++;
      if (acceptedCount === itemCount && tailTimer === undefined) {
        tailTimer = setTimeout((): void => {
          controller.abort(
            new DOMException(
              `Secondary endpoint fan-out exceeded ${CONNECT_QUORUM_TAIL_GRACE_MS}ms tail grace after quorum`,
              'TimeoutError',
            ),
          );
        }, CONNECT_QUORUM_TAIL_GRACE_MS);
      }
    },
    dispose(): void {
      disposed = true;
      if (tailTimer !== undefined) {
        clearTimeout(tailTimer);
        tailTimer = undefined;
      }
    },
  };
}

function appendSkippedOutcomes(
  outcomes: RecordSendOutcome[],
  startIndex: number,
  itemCount: number,
  dwnUrl: string,
  quorumSkipped: boolean,
  itemLabel: string,
): void {
  const reason = quorumSkipped
    ? `quorum was reached and the ${CONNECT_QUORUM_TAIL_GRACE_MS}ms secondary tail grace elapsed`
    : `the ${itemLabel} batch timed out`;
  for (let itemIndex = startIndex; itemIndex < itemCount; itemIndex++) {
    outcomes.push({
      accepted : false,
      detail   : `was not attempted because ${reason}`,
      dwnUrl,
      itemIndex,
      quorumSkipped,
    });
  }
}

function describePermissionScope(scope: DwnPermissionScope): string {
  const module = 'module' in scope ? scope.module : undefined;
  const modulePath = 'modulePath' in scope ? scope.modulePath : undefined;
  return [
    `${scope.interface}.${scope.method}`,
    typeof module === 'string' ? `module ${module}` : undefined,
    typeof modulePath === 'string' ? `path ${modulePath}` : undefined,
  ].filter((part): part is string => part !== undefined).join(', ');
}

function errorDetail(reason: unknown): string {
  return reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason);
}

async function fanOutDataEncodedRecords(
  ownerDid: string,
  agent: EnboxPlatformAgent,
  records: DwnDataEncodedRecordsWriteMessage[],
  dwnEndpointUrls: readonly string[],
): Promise<void> {
  const { outcomes, acceptedPerItem } = await fanOutRecordsPerEndpoint({
    agent,
    targetDid        : ownerDid,
    records          : prepareDwnRecords(records),
    dwnEndpointUrls,
    batchTimeoutMs   : CONNECT_PERMISSION_GRANT_BATCH_TIMEOUT_MS,
    requestTimeoutMs : CONNECT_REQUEST_TIMEOUT_MS,
    itemLabel        : 'record',
    collectSkipped   : false,
  });

  logNonAcceptedOutcomes(outcomes, 'Record');

  if (acceptedPerItem.some((accepted) => !accepted)) {
    throw new Error('Could not send grantKey record to any DWN endpoint.');
  }
}

// ---------------------------------------------------------------------------
// Ceremony collaborators (stubbable seam)
// ---------------------------------------------------------------------------

/**
 * Grant-construction collaborators invoked by {@link executeConnectApproval}
 * through this object so tests can isolate the ceremony orchestration from
 * grant/grantKey construction (which requires a fully provisioned DWN + KMS).
 */
export const ConnectCeremony = {
  createGrantKeyRecordsForGrants,
  createPermissionGrants,
};

function reportConnectApprovalProgress(
  observer: ExecuteConnectApprovalParams['onProgress'],
  phase: ConnectApprovalProgressPhase,
): void {
  try {
    observer?.({ phase });
  } catch {
    logger.error(`Connect approval progress observer failed during '${phase}'.`);
  }
}

// ---------------------------------------------------------------------------
// Approval ceremony
// ---------------------------------------------------------------------------

/** Validate and snapshot optional owner authentication before delegation begins. */
async function prepareConnectApprovalAuthentication(
  params: ExecuteConnectApprovalParams,
): Promise<PreparedOwnerAuthenticationProof | undefined> {
  const { agent, providerDid, request, verifiedRequesterOrigin } = params;
  assertExpectedProviderDid(request, providerDid);
  if (request.requestType === 'authenticate') {
    throw new Error('Connect: use executeConnectAuthentication for an authentication-only request.');
  }
  if (verifiedRequesterOrigin !== undefined) {
    assertVerifiedConnectRequesterOrigin(verifiedRequesterOrigin);
  }
  if (request.authentication === undefined) { return undefined; }
  if (verifiedRequesterOrigin === undefined) {
    throw new Error('Connect authentication: a verified requester origin is required.');
  }
  return await prepareConnectAuthenticationProof({ agent, providerDid, request, verifiedRequesterOrigin });
}

/**
 * Executes the wallet-side connect approval ceremony:
 *
 * 1. Enforces the expected wallet profile, when the requester supplied one.
 * 2. Uses a requester-supplied delegate DID, or mints one (did:jwk with the
 *    derived X25519 private key appended) when omitted.
 * 3. Applies the provider-approved session TTL and builds the session metadata.
 * 4. Prepares each requested module on the owner's DWNs: install,
 *    encryption upgrade, or explicit owner-approved definition replacement,
 *    with fail-closed key validation and remote convergence verification.
 * 5. Creates permission grants (scope guards enforced) and delivers them to
 *    every owner DWN endpoint.
 * 6. Creates and fans out durable grantKey records for encrypted read and
 *    role-based write scopes.
 * 7. Creates per-grant contextId-scoped revocation grants and fans them out.
 *
 * @param params - The approval parameters.
 * @returns The `ConnectApproval` consumed by the kernel's
 *          `ConnectProvider.sealApprovedResponse`, plus the response signer.
 * @throws Error when the request is invalid or required grant delivery fails.
 */
export async function executeConnectApproval(input: ExecuteConnectApprovalParams): Promise<ConnectApprovalResult> {
  // Progress observers and asynchronous collaborators must not change an
  // approved request or its controls while grants are being prepared.
  const params = {
    ...input,
    request                 : structuredClone(input.request),
    approvedModuleOverrides : input.approvedModuleOverrides === undefined ? undefined : [...input.approvedModuleOverrides],
  };
  assertConnectPermissionRequests(params.request.permissionRequests);
  const { agent, providerDid, request } = params;
  // Validate and snapshot before any delegate creation or DWN mutation. Sign
  // only at completion so module setup cannot consume the proof's lifetime.
  const authentication = await prepareConnectApprovalAuthentication(params);
  const approvedModuleOverrides = new Set(params.approvedModuleOverrides);

  const approvalStart = nowMs();
  const numModules = request.permissionRequests.length;
  const numScopes = request.permissionRequests.reduce(
    (sum, permissionRequest) => sum + permissionRequest.permissionScopes.length,
    0,
  );
  // Tracked across the try/finally so the aggregate `executeConnectApproval.total`
  // log emits on both success and failure paths — operators bisecting wall-time
  // from wallet debug logs need the total even when a phase throws.
  let sessionGrantCount = 0;
  let outcome: 'ok' | 'fail' = 'ok';
  logger.log(
    `${CONNECT_PERF_LOG_PREFIX} executeConnectApproval.start `
    + `(modules=${numModules}, scopes=${numScopes})`,
  );

  try {
    validatePermissionRequestModuleUris(request.permissionRequests);
    validatePermissionRequestGrantScopes(request.permissionRequests);
    const preparation = await resolveConnectModulePreparationPlan({
      agent, ownerDid: providerDid, permissionRequests: request.permissionRequests, approvedModuleOverrides,
    });
    const sessionTtlSeconds = resolveSessionTtlSeconds({
      approvedSessionTtlSeconds  : params.approvedSessionTtlSeconds,
      requestedSessionTtlSeconds : request.requestedSessionTtlSeconds,
    });
    const preSuppliedDelegateDid = resolvePreSuppliedDelegateDid(request.delegateDid);

    let delegatePortableDid: PortableDid | undefined;
    let delegateRootPrivateKey: PrivateKeyJwk | undefined;
    let responseSigner: BearerDid;
    let grantedDelegateDid: string;

    reportConnectApprovalProgress(params.onProgress, 'delegate');
    if (preSuppliedDelegateDid !== undefined) {
      grantedDelegateDid = preSuppliedDelegateDid;
      responseSigner = await timed(`${CONNECT_PERF_LOG_PREFIX} responseDid.create`, () => DidJwk.create());
    } else {
      const delegateBearerDid = await timed(`${CONNECT_PERF_LOG_PREFIX} delegateDid.create`, () => DidJwk.create());

      // did:jwk only supports one verification method, but DWN encryption
      // requires an X25519 key-agreement key. Appending the derived X25519
      // private key to the PortableDid ensures the delegate agent's KMS has
      // both keys after import; the derived key is also used to wrap grantKeys
      // for encrypted read and role-based write scopes.
      const ensured = await ensureDelegateX25519PrivateKey(await delegateBearerDid.export());
      delegatePortableDid = ensured.portableDid;
      delegateRootPrivateKey = ensured.x25519PrivateKey;
      responseSigner = delegateBearerDid;
      grantedDelegateDid = delegateBearerDid.uri;
    }

    const preSuppliedDelegateRootPublicKey = preSuppliedDelegateDid !== undefined &&
      request.permissionRequests.some(permissionRequestRequiresGrantKeys)
      ? (await timed(
        `${CONNECT_PERF_LOG_PREFIX} delegateDid.encryptionKey.resolve`,
        () => resolveConnectDelegateEncryptionKeyInfo(agent, grantedDelegateDid),
      )).publicKeyJwk
      : undefined;

    const connectSession = createConnectSessionMetadata({
      applicationId  : request.applicationId,
      appName        : request.appName,
      appIcon        : request.appIcon,
      ttlSeconds     : sessionTtlSeconds,
      clientMetadata : params.verifiedRequesterOrigin === undefined ? request.clientMetadata : {
        ...request.clientMetadata,
        origin: params.verifiedRequesterOrigin,
      },
      transport: params.transport,
    });

    reportConnectApprovalProgress(params.onProgress, 'modules');
    const dwnEndpointUrls = await timed(
      `${CONNECT_PERF_LOG_PREFIX} dwnEndpoints.resolve`,
      () => resolveConnectDwnEndpointUrls(agent, providerDid),
    );
    const preparedDefinitionsByUri = new Map<string, DwnModuleDefinition>();
    await timed(
      `${CONNECT_PERF_LOG_PREFIX} modules.prepare (n=${numModules})`,
      async () => {
        // Prepare in `uses`-dependency order: a composing module's configure
        // is rejected by the DWN unless its `uses` targets are already
        // installed, so dependencies must fully converge (across all endpoints)
        // before their dependents fan out. Independent modules within a level
        // are still prepared concurrently.
        for (const level of orderPermissionRequestsByUsesDependencies(preparation.permissionRequests)) {
          await Promise.all(level.map(
            async ({ moduleDefinition }) => {
              const preparedDefinition = await prepareModule(
                providerDid,
                agent,
                moduleDefinition,
                {
                  allowDefinitionOverride: !preparation.inferredProviderUris.has(moduleDefinition.module)
                    && approvedModuleOverrides.has(moduleDefinition.module),
                  resolvedDwnEndpointUrls: dwnEndpointUrls,
                },
              );
              preparedDefinitionsByUri.set(moduleDefinition.module, preparedDefinition);
            }
          ));
        }
      },
    );

    const permissionScopes = request.permissionRequests.flatMap(
      (permissionRequest) => permissionRequest.permissionScopes,
    );
    reportConnectApprovalProgress(params.onProgress, 'permission-grants');
    const createdGrants = await timed(
      `${CONNECT_PERF_LOG_PREFIX} permissionGrants.createAndFanout (n=${permissionScopes.length})`,
      () => ConnectCeremony.createPermissionGrants(
        providerDid,
        grantedDelegateDid,
        agent,
        permissionScopes,
        connectSession,
        dwnEndpointUrls,
      ),
    );

    let grantOffset = 0;
    const requestsWithGrants = request.permissionRequests.map((permissionRequest) => {
      const nextGrantOffset = grantOffset + permissionRequest.permissionScopes.length;
      const grants = createdGrants.slice(grantOffset, nextGrantOffset);
      grantOffset = nextGrantOffset;
      return { grants, permissionRequest };
    });

    reportConnectApprovalProgress(params.onProgress, 'grant-keys');
    const durableGrantKeyRecords = await timed(
      `${CONNECT_PERF_LOG_PREFIX} grantKeys.create (modules=${numModules})`,
      async () => (await Promise.all(requestsWithGrants.map(
        async ({ grants, permissionRequest }) => {
          if (!permissionRequestRequiresGrantKeys(permissionRequest)) {
            return [];
          }

          return ConnectCeremony.createGrantKeyRecordsForGrants({
            agent,
            ownerDid   : providerDid,
            granteeDid : grantedDelegateDid,
            ...(delegateRootPrivateKey !== undefined
              ? { granteeRootPrivateKey: delegateRootPrivateKey }
              : { granteeRootPublicKey: preSuppliedDelegateRootPublicKey }),
            grantMessages     : grants,
            moduleDefinitions : [preparedDefinitionsByUri.get(permissionRequest.moduleDefinition.module)!],
          });
        }
      ))).flat(),
    );

    await timed(
      `${CONNECT_PERF_LOG_PREFIX} grantKeys.fanout (n=${durableGrantKeyRecords.length})`,
      () => fanOutDataEncodedRecords(providerDid, agent, durableGrantKeyRecords, dwnEndpointUrls),
    );

    // Create per-grant contextId-scoped revocation grants.
    // Each revocation grant authorizes the delegate to write a revocation
    // ONLY for the specific session grant it corresponds to.
    reportConnectApprovalProgress(params.onProgress, 'revocations');
    const permissionsApi = new AgentPermissionsApi({ agent });

    sessionGrantCount = createdGrants.length;

    // Create all revocation grants locally with bounded concurrency.
    // createGrant is local-only (storage + signing) so it's cheap, but we still
    // cap parallelism to avoid head-of-line blocking when the session grant
    // count is large (e.g. dapp requesting many scopes at once).
    // Revocation grants share the same hard expiry but do not duplicate
    // connectSession display metadata; session grouping should use the
    // user-facing permission grants.
    const revGrantResults = await timed(
      `${CONNECT_PERF_LOG_PREFIX} revocationGrants.create (n=${sessionGrantCount})`,
      () => mapConcurrent(
        createdGrants,
        CONNECT_FANOUT_CONCURRENCY,
        (grantMessage) =>
          permissionsApi.createGrant({
            delegated : true,
            store     : true,
            grantedTo : grantedDelegateDid,
            scope     : {
              interface : DwnInterfaceName.Records,
              method    : DwnMethodName.Write,
              module    : PermissionsModule.uri,
              contextId : grantMessage.recordId,
            },
            dateExpires : connectSession.expiresAt,
            author      : providerDid,
          }).then((revGrant) => ({ grantMessage, revGrant })),
      ),
    );

    const sessionRevocations: SessionRevocation[] = revGrantResults.map(({ grantMessage, revGrant }) => ({
      grantId           : grantMessage.recordId,
      revocationGrantId : revGrant.message.recordId,
    }));
    const revocationMessages = revGrantResults.map(({ revGrant }) => revGrant.message);

    // Best-effort revocation fan-out (sync delivers eventually), bounded by
    // the 5s batch deadline and quorum tail grace once every grant lands once.
    if (revocationMessages.length > 0 && dwnEndpointUrls.length > 0) {
      const totalSends = revocationMessages.length * dwnEndpointUrls.length;
      await timed(
        `${CONNECT_PERF_LOG_PREFIX} revocationGrants.fanout (sends=${totalSends}, endpoints=${dwnEndpointUrls.length})`,
        () => fanOutRecordsPerEndpoint({
          agent,
          targetDid      : providerDid,
          records        : prepareDwnRecords(revocationMessages),
          dwnEndpointUrls,
          batchTimeoutMs : CONNECT_REVOCATION_FANOUT_TIMEOUT_MS,
          itemLabel      : 'revocation grant',
          collectSkipped : false,
        }),
      );
    }

    return {
      delegateDid    : grantedDelegateDid,
      delegatePortableDid,
      delegateGrants : [...createdGrants, ...revocationMessages],
      sessionRevocations,
      responseSigner,
      ...(authentication === undefined ? {} : { authenticationProof: await authentication.sign() }),
    };
  } catch (err) {
    outcome = 'fail';
    throw err;
  } finally {
    const totalElapsed = nowMs() - approvalStart;
    logger.log(
      `${CONNECT_PERF_LOG_PREFIX} executeConnectApproval.total ${outcome} in ${totalElapsed.toFixed(1)}ms `
      + `(modules=${numModules}, scopes=${numScopes}, sessionGrants=${sessionGrantCount})`,
    );
  }
}
