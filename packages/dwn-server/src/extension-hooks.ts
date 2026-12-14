import type { GenericMessage } from '@enbox/dwn-sdk-js';
import type { ServerInfo } from '@enbox/dwn-clients';

/**
 * Context passed to a {@link WritePolicyGate} before a mutating DWN message
 * (`RecordsWrite`, `RecordsDelete`, or `ModulesConfigure`) is processed.
 */
export type WritePolicyContext = {
  /** Target tenant DID. */
  tenant: string;
  /** The incoming DWN message being evaluated. */
  message: GenericMessage;
  /**
   * Declared inbound payload size in bytes (`descriptor.dataSize` for
   * `RecordsWrite`, otherwise `0`). Replicated ancestry-only writes
   * (`dwn.applyReplicatedMessage` with `ancestryOnly: true`) intentionally
   * report `0` even when `message.descriptor.dataSize` is non-zero because no
   * blob bytes are transmitted or stored.
   */
  declaredDataSize: number;
  /** Transport over which the message arrived. */
  transport: 'http' | 'ws';
};

/**
 * Decision returned by a {@link WritePolicyGate}.
 * When `allowed` is `false`, the server rejects the write before reading any
 * streaming data body.
 */
export type WritePolicyDecision =
  | { allowed: true }
  | {
    allowed: false;
    /** HTTP status code returned over JSON-RPC HTTP (defaults to `403`). */
    status?: number;
    /** Machine-readable rejection code (e.g. `'TenantStorageQuotaExceeded'` or `'LeaseServiceUnavailable'`). */
    code: string;
    /** Human-readable rejection detail. */
    detail: string;
    /**
     * Whether replication/sync callers should treat this denial as transient
     * and retryable rather than a terminal invalid-message failure.
     *
     * - HTTP `429` is always treated as a retryable rate-limit rejection by
     *   HTTP clients (use a non-429 `4xx` status such as `403` for permanent
     *   denials).
     * - HTTP `5xx` defaults to `true`.
     * - Other `4xx` statuses default to `false` (set `retryable: true` for
     *   renewable leases or transient policy blocks; `TenantMessageQuotaExceeded`
     *   and `TenantStorageQuotaExceeded` remain retryable quota blocks in
     *   `@enbox/dwn-clients`).
     */
    retryable?: boolean;
  };

/**
 * Custom admission/quota gate evaluated before mutating DWN writes are
 * processed by `dwn.processMessage()` or `dwn.applyReplicatedMessage()`.
 */
export type WritePolicyGate = (ctx: WritePolicyContext) => Promise<WritePolicyDecision> | WritePolicyDecision;

/**
 * Hook invoked on `GET /info` allowing callers to advertise custom
 * `registrationRequirements` and extension metadata on {@link ServerInfo}.
 */
export type ServerInfoAugmenter = (info: ServerInfo) => void;

/**
 * Custom HTTP route handler. Return a {@link Response} to handle the request,
 * or `null` to fall through to the server's built-in routing.
 */
export type HttpRouteHandler = (req: Request, url: URL) => Promise<Response | null> | Response | null;

/**
 * Custom authentication guard for `GET /metrics`. Return an error
 * {@link Response} (e.g. `401`) to reject the scrape, or `null` to allow it.
 */
export type MetricsAuthHandler = (req: Request) => Promise<Response | null> | Response | null;
