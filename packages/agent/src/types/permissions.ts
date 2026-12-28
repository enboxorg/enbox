import type { ConnectSessionMetadata, DwnDataEncodedRecordsWriteMessage, DwnInterface, DwnPermissionConditions, DwnPermissionGrant, DwnPermissionRequest, DwnPermissionScope } from './dwn.js';

export type FetchPermissionsParams = {
  author: string;
  target: string;
  grantee?: string;
  grantor?: string;
  module?: string;
  remote?: boolean;
  /** Whether to filter out revoked grants. Defaults to `false`. */
  checkRevoked?: boolean;
  /**
   * When `true`, filters out grants that are not currently active (expired or
   * not yet active) before issuing revocation checks. Defaults to `false`.
   */
  activeOnly?: boolean;
};

export type FetchPermissionRequestParams = {
  author: string;
  target: string;
  module?: string;
  remote?: boolean;
};

export type IsGrantRevokedParams = {
  author: string;
  target: string;
  grantRecordId: string;
  remote?: boolean;
};

export type FetchRevokedGrantIdsParams = {
  author: string;
  target: string;
  grantRecordIds: readonly string[];
  remote?: boolean;
};

export type PermissionGrantEntry = {
  grant: DwnPermissionGrant;
  message: DwnDataEncodedRecordsWriteMessage;
};

export type PermissionRequestEntry = {
  request: DwnPermissionRequest;
  message: DwnDataEncodedRecordsWriteMessage;
};

export type PermissionRevocationEntry = {
  message: DwnDataEncodedRecordsWriteMessage;
};

export type CreateGrantParams = {
  store?: boolean;
  requestId?: string;
  author: string;
  description?: string;
  dateExpires: string;
  grantedTo: string;
  scope: DwnPermissionScope;
  conditions?: DwnPermissionConditions;
  delegated?: boolean;
  /** Connect session metadata for grants created by wallet approval flows. */
  connectSession?: ConnectSessionMetadata;
};

export type CreateRequestParams = {
  store?: boolean;
  author: string;
  description?: string;
  scope: DwnPermissionScope;
  delegated?: boolean;
};

export type CreateRevocationParams = {
  store?: boolean;
  author: string;
  grant: DwnPermissionGrant;
  description?: string;
  /** For delegated revocation: the delegate DID that signs the revocation. */
  granteeDid?: string;
  /** For delegated revocation: the grant ID that authorizes the revocation write. */
  permissionGrantId?: string;
};

export type GetPermissionParams = {
  connectedDid: string;
  delegateDid: string;
  messageType: DwnInterface;
  module?: string;
  modulePath?: string;
  contextId?: string;
  /** Whether to bypass cached grant catalogs and force a fresh grant lookup. */
  forceRefresh?: boolean;
  delegate?: boolean;
};

export interface PermissionsApi {
  /**
   * Get the permission grant for a given author, target, and module. To be used when authoring delegated requests.
   *
   * @throws PermissionGrantNotFoundError if no active grant matches the requested permission scope.
   */
  getPermissionForRequest: (params: GetPermissionParams) => Promise<PermissionGrantEntry>;

  /**
   * Fetch all grants for a given author and target, optionally filtered by a specific grantee, grantor, or module.
   */
  fetchGrants: (params: FetchPermissionsParams) => Promise<PermissionGrantEntry[]>;

  /**
   * Fetch all requests for a given author and target, optionally filtered by a specific module.
   */
  fetchRequests: (params: FetchPermissionRequestParams) => Promise<PermissionRequestEntry[]>;

  /**
  * Check whether a grant is revoked by reading the revocation record for a given grant recordId.
  */
  isGrantRevoked: (request: IsGrantRevokedParams) => Promise<boolean>;

  /**
   * Fetch the subset of grant record IDs that have a stored revocation record.
   *
   * Uses batched `RecordsQuery` requests against `grant/revocation` records, so
   * uncached lookups by non-owner callers (`author !== target`) only see
   * revocations where `author` is the grant's grantee (`descriptor.recipient`)
   * or the revocation author; unrelated third-party callers must use
   * {@link isGrantRevoked} (`RecordsRead`) to discover revocations directly.
   *
   * In addition to revocations visible to `author` via `RecordsQuery`, this
   * method also returns revocations already learned and cached for that same
   * `author` on this agent instance (for example via prior
   * {@link isGrantRevoked} calls) until {@link clear} is called.
   */
  fetchRevokedGrantIds: (params: FetchRevokedGrantIdsParams) => Promise<Set<string>>;

  /**
   * Create a new permission grant, optionally storing it in the DWN.
   */
  createGrant:(params: CreateGrantParams) => Promise<PermissionGrantEntry>;

  /**
   * Create a new permission request, optionally storing it in the DWN.
   */
  createRequest(params: CreateRequestParams): Promise<PermissionRequestEntry>;

  /**
   * Create a new permission revocation, optionally storing it in the DWN.
   */
  createRevocation(params: CreateRevocationParams): Promise<PermissionRevocationEntry>;

  /**
   * Clears cached grant catalogs and known revocations.
   */
  clear: () => Promise<void>;
}
