import type { RecordsWriteMessage } from './records-types.js';
import type { Filter, KeyValues } from './query-types.js';
import type { GenericMessage, GenericMessageReply, MessageSubscription } from './message-types.js';

// ---------------------------------------------------------------------------
// ProgressToken — structured cursor for EventLog replay/resume
// ---------------------------------------------------------------------------

/**
 * Structured cursor for EventLog replay and resume. Replaces the previous
 * opaque `string` cursor to provide explicit ordering semantics required
 * by causal frontier progression in multi-master sync.
 *
 * Comparisons are valid only when `streamId` and `epoch` are equal.
 * `position` is compared numerically (BigInt-safe), never lexicographically.
 * Progress tokens are source-local: they MUST NOT be reused across different
 * remote providers or EventLog instances.
 */
export type ProgressToken = {
  /** Stable identity of the source event stream domain. */
  streamId : string;
  /** Stream generation/version; changes on non-compatible reset. */
  epoch : string;
  /** Monotonic decimal string within `(streamId, epoch)`. Compared numerically. */
  position : string;
  /**
   * The CID of the message associated with this event. Omitted for high-water
   * cursors that do not point at a delivered in-scope message.
   */
  messageCid? : string;
};

/**
 * Reason code for a {@link ProgressGapInfo} — explains why the cursor
 * cannot be resumed.
 */
export type ProgressGapReason = 'token_too_old' | 'token_too_new' | 'epoch_mismatch' | 'stream_mismatch' | 'message_mismatch';

/**
 * Metadata attached to a `DwnError(DwnErrorCode.EventLogProgressGap, ...)`
 * when an EventLog implementation cannot resume from a given cursor.
 *
 * Subscribe handlers translate this into a 410 response.
 */
export type ProgressGapInfo = {
  /** The cursor the consumer requested. */
  requested : ProgressToken;
  /** The oldest token still available for replay. */
  oldestAvailable : ProgressToken;
  /** The latest token available. */
  latestAvailable : ProgressToken;
  /** Why the cursor is no longer valid. */
  reason : ProgressGapReason;
};

/**
 * MessageEvent contains a committed message and an optional initial write message.
 */
export type MessageEvent = {
  message: GenericMessage;
  /** the initial write of the RecordsWrite or RecordsDelete message */
  initialWrite?: RecordsWriteMessage
};

export interface EventSubscription {
  id: string;
  close: () => Promise<void>;
}

export type SubscriptionReply = GenericMessageReply & {
  subscription?: MessageSubscription;
};

// ---------------------------------------------------------------------------
// Subscription events — discriminated union for event + EOSE delivery
// ---------------------------------------------------------------------------

/**
 * A regular subscription event carrying a message and its EventLog progress token.
 */
export type SubscriptionEvent = {
  type : 'event';
  /**
   * Structured progress token assigned by the EventLog implementation. Clients
   * should persist this value and pass it back to `subscribe()` or `read()` to
   * resume from this point.
   */
  cursor : ProgressToken;
  /** The event payload (message + optional initialWrite). */
  event : MessageEvent;
  /** Original row sequence for this message. */
  seq? : string;
  /** CID of the message that produced this event. */
  messageCid? : string;
  /** Whether this event's source row was latest base state at read time. */
  isLatestBaseState? : boolean;
  /** Module index value associated with the source row, when present. */
  module? : string;
  /** Base64url-encoded inline data carried beside the message payload. */
  encodedData? : string;
  /** Latest published ancestor headers carrying disclosed context keys covering this event. */
  publishedAncestors? : RecordsWriteMessage[];
};

/**
 * End-of-Stored-Events marker. Sent after all catch-up events have been replayed
 * from the EventLog. After EOSE, all subsequent events are live.
 *
 * Only delivered when a subscription is created with a `cursor`. Subscriptions
 * without a cursor never receive EOSE.
 */
export type SubscriptionEose = {
  type : 'eose';
  /**
   * Progress token of the last stored event that was replayed.
   * Echoes the input cursor when no stored events matched (i.e. already caught up).
   */
  cursor : ProgressToken;
};

/**
 * Subscription-level error emitted after a subscription is already open.
 *
 * This is used for conditions that invalidate future delivery, such as a
 * delegated subscription grant being revoked after the subscription was
 * authorized. The cursor identifies the event that caused delivery to stop.
 */
export type SubscriptionError = {
  type : 'error';
  cursor : ProgressToken;
  error : {
    code : string;
    detail : string;
  };
};

/**
 * Discriminated union of subscription event types delivered to
 * {@link SubscriptionListener} callbacks.
 */
export type SubscriptionMessage = SubscriptionEvent | SubscriptionEose | SubscriptionError;

/**
 * Callback for {@link EventLog.subscribe}. Receives events, catch-up EOSE
 * markers, or subscription-level errors that stop delivery.
 *
 * A listener may return a promise to signal when the message has been fully
 * processed. Durable event delivery awaits it before advancing the cursor or
 * delivering the next message. Aborting a subscription releases that wait;
 * the in-flight operation may finish, but later delivery is fenced. Transports may instead complete this callback
 * when they accept a message into their own flow-control buffer; the WebSocket
 * client gates its acknowledgements on its consumer's completion.
 */
export type SubscriptionListener = (message: SubscriptionMessage) => void | Promise<void>;

/**
 * Options for {@link EventLog.subscribe}.
 */
export type EventLogSubscribeOptions = {
  /** Local subscription lifetime, including initialization, replay, and live delivery. */
  signal?: AbortSignal;

  /**
   * Progress token to resume from (exclusive — events after this position
   * are replayed). When provided, stored events are replayed first, followed by
   * an EOSE marker, then live events. When omitted, only live events are delivered.
   *
   * Tokens must be obtained from a prior interaction with the same EventLog
   * instance (e.g. `SubscriptionEvent.cursor` or `EventLogReadResult.cursor`).
   */
  cursor? : ProgressToken;

  /**
   * Filters evaluated against event indexes. Events must match at least one
   * filter (OR semantics). When omitted, all events are delivered.
   */
  filters? : Filter[];
};

// ---------------------------------------------------------------------------
// EventLog — persistent, cursor-based event delivery
// ---------------------------------------------------------------------------

/**
 * A single entry returned by {@link EventLog.read}.
 */
export type EventLogEntry = {
  /** Monotonic sequence number scoped to (instance, tenant), as a decimal string. */
  seq: string;

  /** The actual delivered log position. Equal to `seq` for store-backed feeds. */
  position?: string;

  /** The event payload. */
  event: MessageEvent;
  /** Base64url-encoded inline data carried beside the message payload. */
  encodedData?: string;

  /** Indexes associated with the event (used for filter matching). */
  indexes: KeyValues;

  /**
   * The CID of the message that produced this event. Populated by
   * implementations that track it.
   * Consumers should fall back to computing the CID from the message
   * if this is absent.
   */
  messageCid?: string;
};

/**
 * Options accepted by {@link EventLog.read}.
 */
export type EventLogReadOptions = {
  /** Progress token to resume from (exclusive — returns events after this position). */
  cursor? : ProgressToken;

  /** Maximum number of events to return. */
  limit? : number;

  /** Optional filters evaluated server-side. Events must match at least one filter (OR semantics). */
  filters?: Filter[];
};

/**
 * Result returned by {@link EventLog.read}.
 */
export type EventLogReadResult = {
  /** Events matching the read request, ordered by ascending seq. */
  events : EventLogEntry[];

  /** High-water progress token for resuming subsequent reads or subscriptions. */
  cursor? : ProgressToken;

  /** True when the scan reached the captured tenant head. */
  drained : boolean;
};

/**
 * The EventLog interface provides persistent, ordered event storage with
 * cursor-based reads and subscription support.
 *
 * It persists events before delivery, exposing opaque cursor strings
 * that enable cursor-based resume after disconnects.
 *
 * The interface is intentionally transport-agnostic — implementations can be
 * backed by an embedded store, SQL, or another durable ordered feed. Each
 * implementation owns the catch-up + live transition strategy appropriate to
 * its backend.
 */
export interface EventLog {
  /**
   * Read events from the log starting after `cursor`, optionally filtered.
   */
  read(tenant: string, options?: EventLogReadOptions): Promise<EventLogReadResult>;

  /**
   * Subscribe to events for a tenant.
   *
   * When `options.cursor` is provided, the implementation replays stored events
   * from that cursor through the listener, delivers an EOSE marker, then
   * continues with live events. The catch-up → live transition (including
   * buffering and deduplication) is owned by the implementation.
   * Replay listeners run before this promise resolves and must not wait for
   * the returned subscription handle. Durable replay awaits their completion.
   *
   * When `options.cursor` is omitted, only live events are delivered.
   *
   * @param tenant   The tenant DID to subscribe to.
   * @param id       A unique subscription identifier (used for close/tracking).
   * @param listener Callback that receives {@link SubscriptionMessage} events.
   * @param options  Optional cursor and filters for catch-up replay.
   */
  subscribe(tenant: string, id: string, listener: SubscriptionListener, options?: EventLogSubscribeOptions): Promise<EventSubscription>;

  /**
   * Returns the oldest and latest available progress tokens for a tenant,
   * or `undefined` if the tenant has no events. Used to construct
   * `ProgressGap` metadata when a consumer's cursor is no longer replayable.
   */
  getReplayBounds(tenant: string): Promise<{ oldest: ProgressToken; latest: ProgressToken } | undefined>;

  open(): Promise<void>;
  close(): Promise<void>;
}

export type Wake = {
  tenant : string;
  seq : string;
};

export interface WakePublisher {
  publish(wake: Wake): void;

  /**
   * Optional barrier that waits for any in-flight asynchronous wake publications
   * (e.g. cloud Pub/Sub or message broker publishes) to settle before a
   * request-scoped serverless runtime freezes CPU.
   */
  flush?(timeoutMs?: number): Promise<void>;
}

export interface WakeSubscriber {
  subscribe(listener: (wake: Wake) => void): () => void;
}

export interface ReplicationFeedReader {
  logRead(tenant: string, options?: EventLogReadOptions): Promise<EventLogReadResult>;
  logBounds(tenant: string): Promise<{ oldest: ProgressToken; latest: ProgressToken } | undefined>;
  fingerprint(tenant: string, scopes: string[]): Promise<string>;
  epoch(): Promise<string>;
}
