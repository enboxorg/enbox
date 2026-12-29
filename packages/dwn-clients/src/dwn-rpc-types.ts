import type {
  GenericMessage,
  ProgressToken,
  RecordsReadReply,
  ReplicationApplyResult,
  SubscriptionMessage,
  UnionMessageReply,
} from '@enbox/dwn-sdk-js';

// ---------------------------------------------------------------------------
// Transport-layer subscription message types
//
// These extend the DWN SDK's `SubscriptionMessage` union (`event | eose | error`)
// with connection lifecycle notifications synthesized by the transport layer
// (e.g. WebSocket client). The DWN SDK / EventLog never produces these.
// ---------------------------------------------------------------------------

/** Notifies that the transport connection has been lost. */
export type TransportDisconnected = {
  type : 'disconnected';
};

/** Notifies that a reconnection attempt is in progress. */
export type TransportReconnecting = {
  type: 'reconnecting';
  attempt: number;
};

/** Notifies that the connection has been restored and the subscription resubscribed. */
export type TransportReconnected = {
  type : 'reconnected';
};

/** Transport-layer lifecycle messages, synthesized on WebSocket state changes. */
export type TransportMessage = TransportDisconnected | TransportReconnecting | TransportReconnected;

/**
 * The full set of messages a subscription handler can receive — DWN-level
 * events (`event`, `eose`, `error`) plus transport lifecycle notifications
 * (`disconnected`, `reconnecting`, `reconnected`).
 *
 * For local DWN processing the handler only receives `SubscriptionMessage`.
 * For remote WebSocket subscriptions it may also receive `TransportMessage`.
 */
export type DwnSubscriptionMessage = SubscriptionMessage | TransportMessage;

/**
 * Callback that receives subscription messages including transport lifecycle events.
 *
 * A handler may return a promise to signal when the message has been fully
 * processed; the WebSocket transport gates its acknowledgement and reconnect
 * cursor on it. A rejection with {@link SubscriptionHandlerTerminalError}
 * (see `dwn-rpc-error.js`) terminates the tracked subscription without
 * acknowledging the triggering or any later event.
 */
export type DwnSubscriptionHandler = (message: DwnSubscriptionMessage) => void | Promise<void>;

/**
 * A factory callback that reconstructs and re-signs a subscribe message with a
 * cursor injected into the descriptor. Called by the transport layer during
 * automatic resubscription after a WebSocket reconnection.
 *
 * @param cursor - The last received EventLog cursor, or `undefined` for a fresh subscription.
 * @returns A newly constructed and signed DWN subscribe message.
 */
export type ResubscribeFactory = (cursor?: ProgressToken) => Promise<GenericMessage>;

/**
 * Returns a bearer token for a DWN endpoint URL, or `undefined` when the
 * endpoint does not require transport authentication.
 */
export type DwnRpcAuthTokenProvider = (dwnUrl: string) => string | undefined;

/** Endpoint-auth options shared by HTTP and WebSocket DWN transports. */
export type DwnRpcAuthOptions = {
  getBearerToken?: DwnRpcAuthTokenProvider;
};

/**
 * Interface for communicating with {@link https://github.com/enboxorg/enbox | DWN Servers}
 * via JSON-RPC, supporting operations like sending DWN requests.
 */
export interface DwnRpc {
  /**
   * Lists the transport protocols supported by the DWN RPC client, such as HTTP or HTTPS.
   * @returns An array of strings representing the supported transport protocols.
   */
  get transportProtocols(): string[]

  /**
   * Sends a request to a DWN Server using the specified DWN RPC request parameters.
   *
   * @param request - The DWN RPC request containing the URL, target DID, message, and optional data.
   * @returns A promise that resolves to the response from the DWN server.
   */
  sendDwnRequest(request: DwnRpcRequest): Promise<DwnRpcResponse>

  /**
   * Applies a replicated message through the DWN server's replication entry point.
   *
   * This differs from `sendDwnRequest()` in duplicate replay handling: the server
   * calls `Dwn.applyReplicatedMessage()`, which repairs missing replication index
   * entries when the message store already contains the exact message.
   */
  applyReplicatedMessage(request: DwnReplicationApplyRequest): Promise<ReplicationApplyResult>

  /**
   * Releases any persistent transport resources (e.g. pooled WebSocket
   * connections). Transports without persistent resources may implement a
   * no-op or omit this method.
   */
  close?(): Promise<void>
}


/**
 * Represents a JSON RPC request to a DWN server, including the URL, target DID, the message to be
 * processed, and optional data.
 */
export type DwnRpcRequest = {
  /** Optional data to be sent with the request. */
  data?: any;

  /** The URL of the DWN server to which the request is sent. */
  dwnUrl: string;

  /** The message to be processed by the DWN server, which can be a serializable DWN message. */
  message: GenericMessage | { toJSON(): GenericMessage };

  /** The DID of the target to which the message is addressed. */
  targetDid: string;

  /**
   * Optional caller-provided abort signal. Honoured by both HTTP and
   * WebSocket one-shot requests (subscription cancellation is handled
   * separately via `subscription.close()`).
   *
   * Over HTTP, each attempt races against this signal in addition to its
   * own per-attempt timeout via `AbortSignal.any([signal, perAttemptTimeout])`,
   * and aborting short-circuits the retry loop — `AbortError` is treated as
   * non-retryable, so the request fails fast rather than burning the full
   * retry budget. Over WebSocket, an already-aborted signal fails before
   * send and a mid-flight abort rejects immediately and cleans up the
   * pending request.
   *
   * Pass `AbortSignal.timeout(budgetMs)` from latency-sensitive paths
   * (e.g. the wallet-connect "Authorizing" hot path) to cap the worst-case
   * wall-clock time a single request can consume.
   */
  signal?: AbortSignal;

  /**
   * Optional per-attempt request timeout in milliseconds for one-shot requests
   * (ignored for subscriptions). Honoured by both HTTP (per-attempt timeout)
   * and WebSocket (response timeout), replacing the transport default. Pass
   * `AbortSignal.timeout(...)` via `signal` to cap total wall-clock time
   * across retries or transport fallbacks. Use this for legitimate large
   * uploads or latency-sensitive calls that need a custom per-attempt budget.
   */
  timeoutMs?: number;

  /**
   * Subscription options — only set for subscribe requests.
   * Groups the handler, resubscribe factory, and any future subscription
   * options into a single coherent object.
   */
  subscription?: {
    /** Handler that receives subscription events and transport lifecycle messages. */
    handler: DwnSubscriptionHandler;

    /**
     * Factory callback that reconstructs and re-signs a subscribe message with
     * a cursor. Used during automatic resubscription after WebSocket reconnection.
     * If not provided, resubscription will use the original message as-is (only
     * valid for anonymous/unsigned subscriptions).
     */
    resubscribeFactory?: ResubscribeFactory;
  };
};

/**
 * Represents a JSON RPC request to apply a replicated DWN message through the
 * server-side replication entry point.
 */
export type DwnReplicationApplyRequest = {
  /**
   * Marks an intentionally bodyless initial RecordsWrite for ancestry admission.
   * `Applied` with `ancestryOnly: true` does not mean its data is available.
   */
  ancestryOnly?: true;

  /** Optional data to be sent with the request. */
  data?: any;

  /**
   * For an exact duplicate RecordsWrite, the result includes `materialized: true`
   * when that write is current and has its data and either confirmation was requested
   * or the request supplied its body. A superseded write may instead
   * include `currentWriteMaterialized: true` when a newer current write has its data.
   * This is independent of `ancestryOnly`:
   * a missing message still follows normal replicated admission, including
   * ancestry-only admission for a bodyless initial write. Confirmation is available
   * only over HTTP(S) to authenticated local-node clients. No record bytes are returned;
   * absence of `materialized: true` is inconclusive.
   */
  includeMaterializationConfirmation?: boolean;

  /** The URL of the DWN server to which the request is sent. */
  dwnUrl: string;

  /** The replicated message to apply. */
  message: GenericMessage | { toJSON(): GenericMessage };

  /** The DID of the target tenant to which the message is addressed. */
  targetDid: string;

  /** Optional caller-provided abort signal. Honoured by both HTTP and WebSocket transports. */
  signal?: AbortSignal;

  /**
   * Optional per-attempt request timeout in milliseconds. Honoured by both
   * HTTP (per-attempt timeout) and WebSocket (response timeout). Pass
   * `AbortSignal.timeout(...)` via `signal` to cap total wall-clock time
   * across retries or transport fallbacks. When omitted, HTTP replicated apply
   * uses a larger default for data-bearing RecordsWrite messages so large sync
   * uploads are not aborted by the normal short budget.
   */
  timeoutMs?: number;
};

/**
 * Represents the JSON RPC response from a DWN server to a request, combining the results of various
 * DWN operations.
 */
export type DwnRpcResponse = UnionMessageReply & RecordsReadReply;
