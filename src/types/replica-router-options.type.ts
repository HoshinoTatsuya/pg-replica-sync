import type { Clock } from './clock.type';
import type { ReplicaNode } from './replica-node.type';
import type { RouterObserver } from './router-observer.type';

/**
 * The router settings. An optional field can also be passed as
 * `undefined` (including under `exactOptionalPropertyTypes`): that is the default.
 */
export interface ReplicaRouterOptions<TTarget> {
  readonly primary: ReplicaNode<TTarget>;
  /** An empty list is allowed: all reads go to the primary (`no-replicas`). */
  readonly replicas: readonly ReplicaNode<TTarget>[];
  /**
   * The token signing keys, not shorter than 32 bytes: the first one signs, all of them verify
   * (rotation: the new key first, the old one after it while the issued tokens live).
   */
  readonly secrets: readonly (string | Uint8Array)[];
  /**
   * The lifetime ceiling of a node state in the cache, ms (`REPLICA_SYNC_DEFAULTS.STATE_TTL_MS`),
   * not more than `MAX_STATE_TTL_MS`.
   */
  readonly stateTtlMs?: number | undefined;
  /** The ceiling of one probe (connection + query), ms. */
  readonly probeTimeoutMs?: number | undefined;
  /**
   * The lifetime ceiling of a probe connection that did not get established or on which a query
   * did not answer, ms (`REPLICA_SYNC_DEFAULTS.CONNECT_TIMEOUT_MS`): until it the connection
   * is not torn, even if the probe has already been refused by `probeTimeoutMs`.
   */
  readonly connectTimeoutMs?: number | undefined;
  /** A node that did not answer a probe is not polled for this many ms. */
  readonly unavailableRetryMs?: number | undefined;
  /** Without a token: the ceiling of a replica lag behind the primary insert position, bytes. */
  readonly maxLagBytes?: number | undefined;
  /** With a token: how long to wait for catch-up before going to the primary, ms (0 — do not wait). */
  readonly waitForCatchUpMs?: number | undefined;
  /** The interval of polling the replicas during the wait, ms. */
  readonly catchUpPollMs?: number | undefined;
  /** No more than one new probe of a node per this many ms (0 — no ceiling). */
  readonly minProbeIntervalMs?: number | undefined;
  /**
   * How long a token that after a failover no replica can satisfy
   * (another timeline, another cluster, ahead of the primary) holds reads on the
   * primary, ms; an older one is read as without a token (`expiredTokens` in `stats()`).
   * Unsatisfiability is proven by a primary probe started after the first encounter with the
   * token position; a token "without a position" does not age.
   */
  readonly tokenTtlMs?: number | undefined;
  readonly observer?: RouterObserver | undefined;
  /** The cache clock; `performance.now` by default. It must return a finite number. */
  readonly clock?: Clock | undefined;
  /**
   * The clock of the token issue moment — Unix epoch ms, shared by the processes that
   * issue and read tokens; `Date.now` by default. A divergence of the process clocks
   * shifts only the expiry of an unsatisfiable token (see `tokenTtlMs`).
   */
  readonly wallClock?: Clock | undefined;
}
