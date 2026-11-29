import { deepFreeze } from '../deep-freeze';

/** The router defaults; each one is overridden by an option with the same meaning. */
export const REPLICA_SYNC_DEFAULTS = {
  /** How long a node state lives in the cache, ms. */
  STATE_TTL_MS: 250,
  /**
   * The ceiling of `stateTtlMs`, ms: the window in which a replica restart (the replay
   * position after it is SMALLER — a rollback to minRecoveryPoint) may stay
   * unnoticed if the loss of the probe connection did not reach the client.
   */
  MAX_STATE_TTL_MS: 1_000,
  /** The ceiling of one probe (connection establishment + query), ms. */
  PROBE_TIMEOUT_MS: 1_000,
  /**
   * The lifetime ceiling of a probe connection that did not get established or on which a query
   * did not answer, ms (from the start of the establishment or the query). A probe that did not fit into
   * `PROBE_TIMEOUT_MS` is a refusal of this probe, but the connection is not torn until this
   * ceiling: a slow but alive replica (establishment longer than the probe ceiling) gets
   * a ready connection for the next probe, and a frozen one stays unavailable.
   */
  CONNECT_TIMEOUT_MS: 10_000,
  /** How long a node that did not answer a probe is not polled again, ms. */
  UNAVAILABLE_RETRY_MS: 2_000,
  /** Without a token: the ceiling of a replica lag behind the primary, bytes of WAL. */
  MAX_LAG_BYTES: 1_048_576,
  /** Waiting for catch-up before going to the primary, ms (0 — do not wait). */
  WAIT_FOR_CATCH_UP_MS: 0,
  /** The interval of polling the replicas during the wait, ms. */
  CATCH_UP_POLL_MS: 10,
  /**
   * No more than one new probe of a node per this many ms, with any number of reads:
   * a token ahead of a replica requires a fresh probe, and without a ceiling lagging replicas
   * would be polled on every read.
   */
  MIN_PROBE_INTERVAL_MS: 10,
  /**
   * How long a token that after a failover no replica can satisfy
   * (another timeline, another cluster, ahead of the primary) holds reads on the
   * primary, ms; an older one is read as without a token. A token "without a position" does not
   * age: its position is unknown.
   */
  TOKEN_TTL_MS: 60_000,
  /**
   * How many token positions the router remembers (the moment of the first encounter — for
   * the probe frequency ceiling and expiry); the one not seen for the longest time is evicted (LRU).
   */
  POSITION_MEMORY: 1_024,
  /** The ceiling of values that go into timers (`setTimeout` above 2³¹−1 ms fires after 1 ms). */
  MAX_TIMER_MS: 2_147_483_647,
  /** The `application_name` of the probe connections if the address does not set it: visible in pg_stat_activity. */
  APPLICATION_NAME: 'pg-replica-sync',
} as const;
deepFreeze(REPLICA_SYNC_DEFAULTS);
