import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

import { compareLsn } from './compare-lsn';
import { EXCLUSION_REASON } from './constants/exclusion-reason.constant';
import { NODE_ROLE } from './constants/node-role.constant';
import { PROBE_SQL } from './constants/probe-sql.constant';
import { REPLICA_SYNC_DEFAULTS } from './constants/replica-sync-defaults.constant';
import { ROUTE_REASON } from './constants/route-reason.constant';
import { evaluateReplica } from './evaluate-replica';
import { InvalidReplicaSyncOptionsError } from './invalid-replica-sync-options.error';
import { lagBytes } from './lag-bytes';
import { notify } from './notify';
import { ProbeConnection } from './probe-connection';
import { readNodeState } from './read-node-state';
import { requireInteger } from './require-integer';
import { sqlStateOf } from './sql-state-of';
import { StateCache } from './state-cache';
import { toError } from './to-error';
import { TokenCodec } from './token-codec';
import { TransactionNotCommittedError } from './transaction-not-committed.error';
import { TransactionNotOpenError } from './transaction-not-open.error';
import type { Clock } from './types/clock.type';
import type { Evaluated } from './types/evaluated.type';
import type { Exclusion } from './types/exclusion.type';
import type { ExclusionReason } from './types/exclusion-reason.type';
import type { NodeState } from './types/node-state.type';
import type { NotAPool } from './types/not-a-pool.type';
import type { ProbeOutcome } from './types/probe-outcome.type';
import type { ProbeSample } from './types/probe-sample.type';
import type { ReplicaNode } from './types/replica-node.type';
import type { ReplicaRequirement } from './types/replica-requirement.type';
import type { ReplicaRouterOptions } from './types/replica-router-options.type';
import type { RouteDecision } from './types/route-decision.type';
import type { RouteReason } from './types/route-reason.type';
import type { RouterObserver } from './types/router-observer.type';
import type { RouterStats } from './types/router-stats.type';
import type { SqlCommandExecutor } from './types/sql-command-executor.type';
import type { SqlQueryExecutor } from './types/sql-query-executor.type';
import type { WalPosition } from './types/wal-position.type';

/**
 * A "read your writes" router: after a write, a token from the
 * connection on which COMMIT went through (`issueToken(client)` or
 * `commitAndIssueToken(client)`), a read with the token is `route(token)`. A replica
 * is chosen only if it is proven that it has caught up with the token position on the same
 * timeline of the same cluster; everything that could not be established goes to the primary. Without
 * a token — a replica whose lag from the primary insert position is within the ceiling.
 *
 * The node state is taken by own probe connections (one per node) and
 * cached for `stateTtlMs`; concurrent reads wait for one probe of a node, and a new
 * probe of a node happens no more often than `minProbeIntervalMs`. Each `route()` fits into
 * `probeTimeoutMs + waitForCatchUpMs`.
 */
export class ReplicaRouter<TTarget> {
  /**
   * "Primary" reasons that after a failover or a cluster substitution no
   * replica will lift: such a token holds the primary for `tokenTtlMs`, then it is handled as without a token.
   * Expiry happens only if the reason is PROVEN by the primary state from a probe started
   * after the process first met the token position (or by excluding each
   * replica as another cluster). A state taken earlier says nothing about the token:
   * a fresh legitimate token is legitimately ahead of it, and expiry based on it would
   * send the read to a replica without the write. A token "without a position" does NOT
   * belong here: its position is unknown, and "as without a token" could send the read
   * to a replica without this write (with an apply delay it is within the lag ceiling) —
   * it holds the primary until the client gets a new token.
   */
  private static readonly UNSATISFIABLE: ReadonlySet<RouteReason> = new Set<RouteReason>([
    ROUTE_REASON.tokenOtherTimeline,
    ROUTE_REASON.tokenForeign,
    ROUTE_REASON.tokenAheadOfPrimary,
  ]);

  /** SQLSTATE: a transaction block command outside a transaction. */
  private static readonly NO_ACTIVE_TRANSACTION = '25P01';
  /** SQLSTATE: the transaction is in error, commands until its end are rejected. */
  private static readonly IN_FAILED_TRANSACTION = '25P02';

  private readonly codec: TokenCodec;
  private readonly primary: ReplicaNode<TTarget>;
  private readonly replicas: readonly ReplicaNode<TTarget>[];
  private readonly connections = new Map<string, ProbeConnection>();
  private readonly inflight = new Map<string, Promise<ProbeSample>>();
  private readonly inflightSeq = new Map<string, number>();
  /**
   * Token position → the probe number at the first encounter with it (the probe frequency
   * ceiling and the proof of unsatisfiability), no more than `POSITION_MEMORY`
   * entries, the one not seen for the longest time is evicted (LRU).
   */
  private readonly seenPositions = new Map<string, number>();
  /** The last timeline that the WAL receiver showed on the replica instance. */
  private readonly lastTimeline = new Map<string, { readonly instance: string; readonly timeline: number }>();
  private readonly requirements = new WeakMap<RouteDecision<TTarget>, ReplicaRequirement>();
  private readonly cache: StateCache;
  private readonly probeTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly maxLagBytes: bigint;
  private readonly waitForCatchUpMs: number;
  private readonly catchUpPollMs: number;
  private readonly minProbeIntervalMs: number;
  private readonly tokenTtlMs: number;
  private readonly observer: RouterObserver;
  private readonly clock: Clock;
  private readonly wallClock: Clock;
  private readonly closing = new AbortController();
  private seq = 0;
  private turn = 0;
  private closed = false;
  private readonly counters = {
    replica: 0,
    primary: 0,
    probesOk: 0,
    probesFailed: 0,
    expiredTokens: 0,
    confirmed: 0,
    rejected: 0,
    rejections: new Map<ExclusionReason, number>(),
    reasons: new Map<RouteReason, number>(),
    exclusions: new Map<ExclusionReason, number>(),
    lag: new Map<string, bigint | null>(),
  };

  constructor(options: ReplicaRouterOptions<TTarget>) {
    this.codec = new TokenCodec(options.secrets);
    this.primary = options.primary;
    this.replicas = [...options.replicas];
    const names = [this.primary, ...this.replicas].map((node) => node.name);
    for (const name of names) {
      if (typeof name !== 'string' || name.length === 0) {
        throw new InvalidReplicaSyncOptionsError('a node name is empty');
      }
    }
    if (new Set(names).size !== names.length) {
      throw new InvalidReplicaSyncOptionsError(`node names repeat: ${names.join(', ')}`);
    }
    const D = REPLICA_SYNC_DEFAULTS;
    const stateTtlMs = requireInteger(
      'stateTtlMs',
      options.stateTtlMs ?? D.STATE_TTL_MS,
      1,
      D.MAX_STATE_TTL_MS,
    );
    this.probeTimeoutMs = requireInteger(
      'probeTimeoutMs',
      options.probeTimeoutMs ?? D.PROBE_TIMEOUT_MS,
      1,
      D.MAX_TIMER_MS,
    );
    this.connectTimeoutMs = requireInteger(
      'connectTimeoutMs',
      options.connectTimeoutMs ?? D.CONNECT_TIMEOUT_MS,
      1,
      D.MAX_TIMER_MS,
    );
    const retryMs = requireInteger(
      'unavailableRetryMs',
      options.unavailableRetryMs ?? D.UNAVAILABLE_RETRY_MS,
      1,
    );
    this.maxLagBytes = BigInt(requireInteger('maxLagBytes', options.maxLagBytes ?? D.MAX_LAG_BYTES, 0));
    this.waitForCatchUpMs = requireInteger(
      'waitForCatchUpMs',
      options.waitForCatchUpMs ?? D.WAIT_FOR_CATCH_UP_MS,
      0,
      D.MAX_TIMER_MS - this.probeTimeoutMs,
    );
    this.catchUpPollMs = requireInteger(
      'catchUpPollMs',
      options.catchUpPollMs ?? D.CATCH_UP_POLL_MS,
      1,
      D.MAX_TIMER_MS,
    );
    this.minProbeIntervalMs = requireInteger(
      'minProbeIntervalMs',
      options.minProbeIntervalMs ?? D.MIN_PROBE_INTERVAL_MS,
      0,
    );
    this.tokenTtlMs = requireInteger('tokenTtlMs', options.tokenTtlMs ?? D.TOKEN_TTL_MS, 1);
    this.observer = options.observer ?? {};
    this.clock = options.clock ?? (() => performance.now());
    this.wallClock = options.wallClock ?? (() => Date.now());
    ReplicaRouter.requireClock('clock', this.clock);
    ReplicaRouter.requireClock('wallClock', this.wallClock);
    this.cache = new StateCache(new Set(names), stateTtlMs, retryMs, this.clock);
    for (const node of [this.primary, ...this.replicas]) {
      this.connections.set(
        node.name,
        new ProbeConnection(
          node.name,
          node.connection,
          this.probeTimeoutMs,
          () => this.cache.delete(node.name),
          this.connectTimeoutMs,
        ),
      );
      this.counters.lag.set(node.name, null);
    }
    this.counters.lag.delete(this.primary.name);
  }

  /**
   * The position token after a write — from the `executor` on which COMMIT went through (or from
   * any primary connection AFTER COMMIT returned: the insert position
   * is monotonic). The argument is required: a probe connection or a pool does not see
   * an uncommitted transaction of ANOTHER connection, and a token taken by them before
   * COMMIT would be smaller than the commit position — a replica would "catch up" with it without
   * this write. If the position could not be determined (the node is in recovery, a transaction with
   * a write on this connection is not committed, a refusal, the time ceiling), the token is
   * "primary only", not an exception: a client with it reads from the primary.
   * The same after `close()`: the write has already gone through, and an exception would look like its
   * refusal and push towards a retry.
   */
  async issueToken(executor: SqlQueryExecutor): Promise<string> {
    ReplicaRouter.requireExecutor('issueToken', executor);
    return this.tokenAfterCommit(executor);
  }

  /**
   * COMMIT on the connection of the write transaction and the token from it — the order "first
   * COMMIT, then the position" is held by the package, not by the caller.
   *
   * Before COMMIT the INVARIANT is checked, not the shape of the object: a transaction is open
   * on this connection. The check is `SAVEPOINT`: outside a transaction Postgres answers
   * with the refusal 25P01, inside one it creates a savepoint that COMMIT commits
   * together with everything. A pool or a wrapper over a pool would send the query to another
   * connection without a transaction — `TransactionNotOpenError`, and COMMIT is not
   * sent at all (the caller's transaction stays open rather than
   * "committed" with a warning on someone else's connection). A transaction in error
   * (25P02) is finished with ROLLBACK — `TransactionNotCommittedError`; a refusal of the
   * COMMIT itself is its exception. The SQLSTATE is also looked for in the `cause` chain (wrappers).
   *
   * An exception means "there is no write or it is unknown what happened to it": the caller
   * must finish the transaction (`catch → ROLLBACK`), otherwise the connection goes to the
   * pool with an open transaction. A closed router does not cancel COMMIT:
   * an exception before COMMIT on a regular shutdown would leave the transaction open, and
   * its write would be committed by someone else's COMMIT from the pool. After `close()` — COMMIT as
   * usual and a "primary only" token. A transaction that SAVEPOINT found
   * healthy is committed after a COMMIT without an exception — and a driver without the response
   * tag (`command`) does not get "rolled back" (a retry would write a duplicate).
   */
  async commitAndIssueToken(client: SqlCommandExecutor & NotAPool): Promise<string> {
    ReplicaRouter.requireExecutor('commitAndIssueToken', client);
    let failedTransaction = false;
    try {
      await client.query('SAVEPOINT pg_replica_sync_commit');
    } catch (error) {
      const code = sqlStateOf(error);
      if (code === ReplicaRouter.NO_ACTIVE_TRANSACTION) {
        throw new TransactionNotOpenError();
      }
      if (code !== ReplicaRouter.IN_FAILED_TRANSACTION) {
        throw error;
      }
      failedTransaction = true;
    }
    if (failedTransaction) {
      // Postgres would execute COMMIT as ROLLBACK; we finish explicitly — the connection is left without a transaction.
      await client.query('ROLLBACK');
      throw new TransactionNotCommittedError('ROLLBACK');
    }
    const result = await client.query('COMMIT');
    if (result?.command === 'ROLLBACK') {
      throw new TransactionNotCommittedError('ROLLBACK');
    }
    return this.tokenAfterCommit(client);
  }

  /**
   * Where to read. No token (`undefined`, `null`, an empty string) —
   * a replica with the lag within the ceiling. With a token — only a replica that has caught up with it;
   * a token that did not parse — the primary. Does not throw on node refusals: a refusal is an
   * exclusion of the replica and, in the end, the primary. Lasts no longer than
   * `probeTimeoutMs + waitForCatchUpMs`.
   */
  async route(token?: string | null): Promise<RouteDecision<TTarget>> {
    this.assertOpen();
    const deadline = performance.now() + this.probeTimeoutMs + this.waitForCatchUpMs;
    return this.decide(await this.resolve(token, deadline));
  }

  /**
   * Confirm the "replica" decision on the connection that the read will use: the same
   * probe and the same conditions, but on the read server. Needed for balancer nodes
   * (`balanced: true`, `decision.mustConfirm`): the router probe saw one
   * server, while the read connection could get to another. A "primary" decision is
   * `true`. A refusal, the time ceiling, "could not determine", a closed
   * router — `false`: read from the primary.
   */
  async confirm(decision: RouteDecision<TTarget>, executor: SqlQueryExecutor): Promise<boolean> {
    if (decision.role !== NODE_ROLE.replica) {
      return true;
    }
    const requirement = this.requirements.get(decision);
    if (requirement === undefined) {
      throw new TypeError('confirm: the decision was not issued by this router');
    }
    ReplicaRouter.requireExecutor('confirm', executor);
    let reason: ExclusionReason | null;
    let failure: Error | undefined;
    try {
      if (this.closed) {
        // The decision was obtained before close(): the read does not fail but goes to the primary.
        throw new Error('ReplicaRouter is closed: no confirmation');
      }
      const rows = await this.queryWithin(executor);
      const state = this.withLastTimeline(decision.node, readNodeState(rows[0]), false);
      reason = evaluateReplica({ ok: true, state }, requirement);
    } catch (error) {
      failure = toError(error);
      reason = EXCLUSION_REASON.unavailable;
    }
    const confirmed = reason === null;
    if (reason === null) {
      this.counters.confirmed += 1;
    } else {
      this.counters.rejected += 1;
      this.counters.rejections.set(reason, (this.counters.rejections.get(reason) ?? 0) + 1);
    }
    notify(() => this.observer.confirmed, {
      decision: decision as RouteDecision<unknown>,
      confirmed,
      reason,
      ...(failure === undefined ? {} : { error: failure }),
    });
    return confirmed;
  }

  /** Counters; the result is serialized by `JSON.stringify` (the lag is a number, not a `bigint`). */
  stats(): RouterStats {
    return {
      reads: { replica: this.counters.replica, primary: this.counters.primary },
      reasons: Object.fromEntries(this.counters.reasons),
      exclusions: Object.fromEntries(this.counters.exclusions),
      probes: { ok: this.counters.probesOk, failed: this.counters.probesFailed },
      lagBytes: Object.fromEntries(
        [...this.counters.lag].map(([node, lag]) => [
          node,
          lag === null ? null : ReplicaRouter.toSafeNumber(lag),
        ]),
      ),
      expiredTokens: this.counters.expiredTokens,
      confirms: {
        confirmed: this.counters.confirmed,
        rejected: this.counters.rejected,
        reasons: Object.fromEntries(this.counters.rejections),
      },
    };
  }

  /**
   * Close the probe connections; they are not opened again. Ongoing `route()` calls
   * stop waiting and probing and decide "primary" by what they already know.
   * The `target` connections belong to the caller.
   */
  async close(): Promise<void> {
    this.closed = true;
    this.closing.abort();
    await Promise.all([...this.connections.values()].map((connection) => connection.close()));
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  private static requireExecutor(method: string, executor: unknown): void {
    if (
      typeof executor !== 'object' ||
      executor === null ||
      typeof (executor as { query?: unknown }).query !== 'function'
    ) {
      throw new TypeError(
        `${method}: an executor is required — the primary connection on which COMMIT went through (pg.Client, pg.PoolClient), or a pool after COMMIT returned`,
      );
    }
  }

  /**
   * The clocks must give a finite number already at creation: a cache clock that returned
   * a non-number would make the cache eternal (or turn it off), an issue clock would give tokens
   * without an expiry. A configuration error is visible at startup, not as silence of the ceilings.
   */
  private static requireClock(name: string, clock: Clock): void {
    if (typeof clock !== 'function') {
      throw new InvalidReplicaSyncOptionsError(`${name}: a function is expected, got ${typeof clock}`);
    }
    const value = clock();
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new InvalidReplicaSyncOptionsError(
        `${name}: the clock returned a non-finite number (${String(value)})`,
      );
    }
  }

  /**
   * The probe number at the moment the process first saw the token POSITION. A probe with
   * a greater number is started after that — that is, after the token with this
   * position was issued: the primary insert position by its start is not smaller than the token position
   * (if the primary did not change), and "the replica lags" in it is not by a snapshot before the
   * write. The key is the position, not the token string: tokens of one position (different
   * issue moments) share one entry, and that is correct — by the issue of any of them
   * the insert position had already reached this one. The memory is bounded (`POSITION_MEMORY`):
   * the keys come from clients. The position not seen for the longest time is evicted (LRU),
   * not the first inserted one: a hot position does not go away because of a stream of new ones.
   * An evicted one is considered new at the next encounter — one extra probe and
   * a conservative answer, not an error.
   */
  private firstSeen(position: WalPosition): number {
    const key = `${position.systemId}/${position.timeline}/${position.lsn.toString(16)}`;
    const known = this.seenPositions.get(key);
    if (known !== undefined) {
      this.seenPositions.delete(key);
      this.seenPositions.set(key, known);
      return known;
    }
    if (this.seenPositions.size >= REPLICA_SYNC_DEFAULTS.POSITION_MEMORY) {
      const oldest = this.seenPositions.keys().next();
      if (oldest.done !== true) {
        this.seenPositions.delete(oldest.value);
      }
    }
    this.seenPositions.set(key, this.seq);
    return this.seq;
  }

  /**
   * The issue moment by `wallClock`. A clock that started returning something wrong (not a number,
   * a negative one) does not fail the issue of a token AFTER a write: the moment is 0, that is
   * "long ago", and expiry still requires a proven unsatisfiability.
   */
  private issuedAt(): number {
    const value = Math.floor(this.wallClock());
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }

  /** The token after COMMIT: the position from the write connection, and on a refusal or after `close()` — "primary only". */
  private async tokenAfterCommit(executor: SqlQueryExecutor): Promise<string> {
    try {
      if (this.closed) {
        throw new Error('ReplicaRouter is closed: a "primary only" token');
      }
      const rows = await this.queryWithin(executor);
      return this.codec.encode(this.positionAfterCommit(rows[0]), this.issuedAt());
    } catch (error) {
      notify(() => this.observer.tokenUnresolved, { error: toError(error) });
      return this.codec.encode(null, this.issuedAt());
    }
  }

  private async resolve(token: string | null | undefined, deadline: number): Promise<RouteDecision<TTarget>> {
    if (this.replicas.length === 0) {
      return this.toPrimary(ROUTE_REASON.noReplicas, [], 0);
    }
    if (token === undefined || token === null || token === '') {
      return this.routeWithoutToken(deadline, false);
    }
    const decoded =
      typeof token === 'string'
        ? this.codec.decode(token)
        : { kind: 'invalid' as const, detail: 'not a string' };
    if (decoded.kind === 'invalid') {
      return this.toPrimary(ROUTE_REASON.tokenInvalid, [], 0);
    }
    if (decoded.kind === 'unresolved') {
      return this.toPrimary(ROUTE_REASON.tokenUnresolved, [], 0);
    }
    // The age by the clocks of the issuer and the reader: their divergence shifts the expiry, but
    // decides nothing by itself — only a PROVEN unsatisfiable token expires.
    const expired = this.issuedAt() - decoded.issuedAt > this.tokenTtlMs;
    const routed = await this.routeWithPosition(decoded.position, deadline, expired);
    if (expired && routed.unsatisfiable) {
      return this.routeExpired(deadline);
    }
    return routed.decision;
  }

  /** A token older than `tokenTtlMs` that after a failover no replica can satisfy: the read goes as without a token. */
  private routeExpired(deadline: number): Promise<RouteDecision<TTarget>> {
    this.counters.expiredTokens += 1;
    return this.routeWithoutToken(deadline, true);
  }

  /**
   * The decision by the token position and the flag "unsatisfiability is proven" (for
   * expiry). `expired` means the token is older than the expiry: then the reason for going to the primary
   * is established by a primary probe started after the first encounter with the position,
   * even if the cache has an earlier state.
   */
  private async routeWithPosition(
    position: WalPosition,
    deadline: number,
    expired: boolean,
  ): Promise<{ readonly decision: RouteDecision<TTarget>; readonly unsatisfiable: boolean }> {
    const requirement: ReplicaRequirement = { kind: 'position', position };
    const seenSince = this.firstSeen(position);
    // First only the cache: a replica that caught up by the cache needs no probe. The cache lives
    // no longer than `stateTtlMs` and loses a node whose probe connection broke
    // (a replica restart rolls back the replay position).
    const cached = this.evaluateAll(requirement, (node) => this.cache.get(node.name)?.outcome);
    const fromCache = this.pick(cached);
    if (fromCache !== null) {
      return {
        decision: this.toReplica(fromCache, ROUTE_REASON.replicaCaughtUp, cached, 0, requirement),
        unsatisfiable: false,
      };
    }
    // Not in the cache or lagging — a fresh probe; other cache exclusions live until their ceiling.
    // The first probes are bounded by their own ceiling (`probeTimeoutMs`): a race with the
    // read ceiling would cut them exactly at it, earlier than their own outcome.
    let evaluated = await this.evaluateFresh(
      requirement,
      Number.POSITIVE_INFINITY,
      (outcome) => evaluateReplica(outcome, requirement) === EXCLUSION_REASON.behind,
      [],
      seenSince,
    );
    let polls = 0;
    let chosen = this.pick(evaluated);
    if (chosen === null && this.waitForCatchUpMs > 0 && this.anyBehind(evaluated)) {
      const waitUntil = Math.min(performance.now() + this.waitForCatchUpMs, deadline);
      while (chosen === null && this.anyBehind(evaluated)) {
        // The pause is interrupted by close(): the wait does not drag on to its ceiling after closing.
        const pause = sleep(this.catchUpPollMs, undefined, { signal: this.closing.signal }).catch(
          () => undefined,
        );
        if ((await this.within(pause, waitUntil)) === null || this.closing.signal.aborted) {
          break;
        }
        polls += 1;
        const behind = new Set(
          evaluated.filter((entry) => entry.reason === EXCLUSION_REASON.behind).map((entry) => entry.node),
        );
        evaluated = await this.evaluateFresh(
          requirement,
          waitUntil,
          (_outcome, node) => behind.has(node),
          evaluated,
          seenSince,
        );
        chosen = this.pick(evaluated);
      }
    }
    if (chosen !== null) {
      return {
        decision: this.toReplica(chosen, ROUTE_REASON.replicaCaughtUp, evaluated, polls, requirement),
        unsatisfiable: false,
      };
    }
    const fallback = await this.fallbackReason(position, evaluated, deadline, seenSince, expired);
    return {
      decision: this.toPrimary(fallback.reason, this.exclusionsOf(evaluated), polls),
      unsatisfiable: fallback.proven && ReplicaRouter.UNSATISFIABLE.has(fallback.reason),
    };
  }

  /**
   * Without a token: the primary state (the probe is bounded by its own ceiling, and after
   * an expired token by the rest of the read ceiling), then the replicas — up to the read ceiling.
   */
  private async routeWithoutToken(
    deadline: number,
    primaryWithinDeadline: boolean,
  ): Promise<RouteDecision<TTarget>> {
    const sample = await this.within(
      this.state(this.primary),
      primaryWithinDeadline ? deadline : Number.POSITIVE_INFINITY,
    );
    const outcome = sample?.value.outcome;
    const state = outcome?.ok ? outcome.state : null;
    if (
      state === null ||
      state.inRecovery ||
      state.insertLsn === null ||
      state.timeline === null ||
      state.systemId === null
    ) {
      return this.toPrimary(ROUTE_REASON.primaryStateUnknown, [], 0);
    }
    const requirement: ReplicaRequirement = {
      kind: 'lag',
      systemId: state.systemId,
      timeline: state.timeline,
      primaryInsertLsn: state.insertLsn,
      maxLagBytes: this.maxLagBytes,
    };
    const evaluated = await this.evaluateFresh(requirement, deadline, () => false);
    const chosen = this.pick(evaluated);
    if (chosen !== null) {
      return this.toReplica(chosen, ROUTE_REASON.replicaWithinLag, evaluated, 0, requirement);
    }
    return this.toPrimary(ROUTE_REASON.noReplicaEligible, this.exclusionsOf(evaluated), 0);
  }

  /**
   * Why the primary: by the exclusions and (if possible) by the primary state.
   * "The token is ahead of the primary" is named only by a state from a probe started
   * AFTER the process first met the token position: the token was issued before that, and
   * a primary snapshot taken earlier is legitimately behind it. No fresh state (the read
   * ceiling, a refusal) — `no-replica-eligible`, not a false alarm.
   *
   * `proven` means the reason is established by such a state (or each replica is
   * another cluster): only then does an expired token expire. A primary cache
   * taken before the first encounter with the position proves nothing, however old it
   * is and however the process clocks diverge. `requireFresh` (an expired
   * token) — such a state is obtained by a probe even if the cache says "behind".
   */
  private async fallbackReason(
    position: WalPosition,
    evaluated: readonly Evaluated<TTarget>[],
    deadline: number,
    seenSince: number,
    requireFresh: boolean,
  ): Promise<{ readonly reason: RouteReason; readonly proven: boolean }> {
    if (evaluated.length > 0 && evaluated.every((entry) => entry.reason === EXCLUSION_REASON.otherCluster)) {
      return { reason: ROUTE_REASON.tokenForeign, proven: true };
    }
    const cached = this.cache.get(this.primary.name);
    let state: NodeState | null =
      cached?.outcome.ok && !cached.outcome.state.inRecovery ? cached.outcome.state : null;
    let after = cached !== undefined && cached.seq > seenSince;
    if (state === null || ReplicaRouter.ahead(position, state) || (requireFresh && !after)) {
      const sample = await this.within(
        this.state(this.primary, { maxAgeMs: this.minProbeIntervalMs, startedAfterSeq: seenSince }),
        deadline,
      );
      const outcome = sample?.value.outcome;
      if (sample === null || outcome === undefined || !outcome.ok || outcome.state.inRecovery) {
        return { reason: ROUTE_REASON.noReplicaEligible, proven: false };
      }
      state = outcome.state;
      after = sample.value.seq > seenSince;
    }
    if (state.systemId !== null && state.systemId !== position.systemId) {
      return { reason: ROUTE_REASON.tokenForeign, proven: after };
    }
    if (state.timeline !== null && state.timeline !== position.timeline) {
      return { reason: ROUTE_REASON.tokenOtherTimeline, proven: after };
    }
    if (ReplicaRouter.ahead(position, state) && after) {
      return { reason: ROUTE_REASON.tokenAheadOfPrimary, proven: true };
    }
    return { reason: ROUTE_REASON.noReplicaEligible, proven: false };
  }

  /** The lag in bytes as a number: JSON-serializable; above 2⁵³ (8 PiB of WAL) it is a ceiling, not a silent loss of precision. */
  private static toSafeNumber(value: bigint): number {
    return value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value);
  }

  private static ahead(position: WalPosition, primary: NodeState): boolean {
    return (
      primary.systemId === position.systemId &&
      primary.timeline === position.timeline &&
      primary.insertLsn !== null &&
      compareLsn(position.lsn, primary.insertLsn) > 0
    );
  }

  private evaluateAll(
    requirement: ReplicaRequirement,
    outcomeOf: (node: ReplicaNode<TTarget>) => ProbeOutcome | undefined,
  ): Evaluated<TTarget>[] {
    return this.replicas.flatMap((node) => {
      const outcome = outcomeOf(node);
      return outcome === undefined
        ? []
        : [{ node: node.name, replica: node, reason: evaluateReplica(outcome, requirement) }];
    });
  }

  /**
   * The state of each replica, in parallel: from the cache, or by a fresh probe if it is
   * not in the cache or `needsProbe` (with the frequency ceiling). A refusal still living in the cache
   * is not polled again until its ceiling. A probe that did not make it by the `deadline`
   * gives the previous estimate of the node from `previous` (a poll during the wait), and without it
   * `unavailable` for this read; the probe itself lives until its ceiling and
   * gets into the cache.
   */
  private async evaluateFresh(
    requirement: ReplicaRequirement,
    deadline: number,
    needsProbe: (cached: ProbeOutcome, node: string) => boolean,
    previous: readonly Evaluated<TTarget>[] = [],
    tokenSeenSince?: number,
  ): Promise<Evaluated<TTarget>[]> {
    const outcomes = await Promise.all(
      this.replicas.map(async (node): Promise<ProbeOutcome | null> => {
        const cached = this.cache.get(node.name)?.outcome;
        if (cached !== undefined && (!cached.ok || !needsProbe(cached, node.name))) {
          return cached;
        }
        const sample = await this.within(
          this.state(node, {
            maxAgeMs: this.minProbeIntervalMs,
            ...(tokenSeenSince === undefined ? {} : { startedAfterSeq: tokenSeenSince }),
          }),
          deadline,
        );
        return sample === null ? null : sample.value.outcome;
      }),
    );
    const evaluated = this.replicas.map((node, index): Evaluated<TTarget> => {
      const outcome = outcomes[index] ?? null;
      if (outcome !== null) {
        return { node: node.name, replica: node, reason: evaluateReplica(outcome, requirement) };
      }
      const before = previous.find((entry) => entry.node === node.name);
      return before ?? { node: node.name, replica: node, reason: EXCLUSION_REASON.unavailable };
    });
    this.recordLag(outcomes);
    return evaluated;
  }

  private recordLag(outcomes: readonly (ProbeOutcome | null | undefined)[]): void {
    const primary = this.cache.get(this.primary.name)?.outcome;
    const insertLsn = primary?.ok && !primary.state.inRecovery ? primary.state.insertLsn : null;
    this.replicas.forEach((node, index) => {
      const outcome = outcomes[index];
      const replay = outcome?.ok && outcome.state.inRecovery ? outcome.state.replayLsn : null;
      if (insertLsn !== null && replay !== null) {
        this.counters.lag.set(node.name, lagBytes(insertLsn, replay));
      } else if (outcome !== undefined && outcome !== null && !outcome.ok) {
        this.counters.lag.set(node.name, null);
      }
    });
  }

  /**
   * The state of a node: from the cache or a probe. Concurrent calls for one node wait for
   * ONE probe. `maxAgeMs`: the cache is usable only if its probe was started not earlier than
   * that many ms ago (the frequency ceiling: a younger one gets no repeated probe), and with
   * `startedAfterSeq` also only if the probe was started AFTER this
   * process first saw the token: a probe taken earlier says nothing about the token's write,
   * and a read right after its own write gets a fresh probe rather than
   * "lags" by someone else's. The same for an ongoing probe: one started earlier is not usable,
   * it is waited for and the node is probed again. The clocks do not take part: a divergence of the
   * process clocks does not remove the ceiling and does not hand out someone else's probe.
   * A refusal from the cache is always usable — until its ceiling.
   */
  private state(
    node: ReplicaNode<TTarget>,
    freshness: { readonly maxAgeMs?: number; readonly startedAfterSeq?: number } = {},
  ): Promise<ProbeSample> {
    const entry = this.cache.get(node.name);
    if (
      entry !== undefined &&
      (!entry.outcome.ok ||
        freshness.maxAgeMs === undefined ||
        (performance.now() - entry.startedAt < freshness.maxAgeMs &&
          (freshness.startedAfterSeq === undefined || entry.seq > freshness.startedAfterSeq)))
    ) {
      return Promise.resolve({ outcome: entry.outcome, seq: entry.seq });
    }
    const running = this.inflight.get(node.name);
    if (running !== undefined) {
      const runningSeq = this.inflightSeq.get(node.name) ?? 0;
      if (freshness.startedAfterSeq === undefined || runningSeq > freshness.startedAfterSeq) {
        return running;
      }
      // The ongoing probe was started before the first encounter with the position: it says nothing
      // about its write. Wait for it (one probe of a node at a time) and decide again: the next one
      // starts after it — or this call joins it.
      return running.then(() => this.state(node, freshness));
    }
    this.seq += 1;
    const seq = this.seq;
    const probe = this.probe(node, seq).finally(() => {
      if (this.inflightSeq.get(node.name) === seq) {
        this.inflight.delete(node.name);
        this.inflightSeq.delete(node.name);
      }
    });
    this.inflight.set(node.name, probe);
    this.inflightSeq.set(node.name, seq);
    return probe;
  }

  private async probe(node: ReplicaNode<TTarget>, seq: number): Promise<ProbeSample> {
    const startedAt = performance.now();
    let outcome: ProbeOutcome;
    try {
      const rows = await this.connectionOf(node.name).query(PROBE_SQL.STATE);
      outcome = { ok: true, state: this.withLastTimeline(node.name, readNodeState(rows[0]), true) };
      this.counters.probesOk += 1;
    } catch (error) {
      outcome = { ok: false, error: toError(error) };
      this.counters.probesFailed += 1;
    }
    if (!this.closed) {
      this.cache.set(node.name, outcome, { seq, startedAt });
    }
    notify(() => this.observer.probed, {
      node: node.name,
      outcome,
      durationMs: performance.now() - startedAt,
    });
    return { outcome, seq };
  }

  /**
   * The timeline of a replica whose WAL receiver does not work (the primary is down or
   * unreachable): the one the receiver showed on THE SAME server instance
   * (a restart is another instance, and the previous knowledge does not carry over). A replica can
   * change its timeline only by following a new primary — that is,
   * after a failover, where a write lost in it is not visible on the new primary either.
   * The substitution does not depend on the privilege on `pg_stat_wal_receiver`: without it the
   * timeline is never visible, and there is nothing to substitute — "no privileges" stays.
   */
  private withLastTimeline(node: string, state: NodeState, remember: boolean): NodeState {
    if (!state.inRecovery || state.instance === null) {
      return state;
    }
    if (state.timeline !== null) {
      if (remember) {
        this.lastTimeline.set(node, { instance: state.instance, timeline: state.timeline });
      }
      return state;
    }
    const known = this.lastTimeline.get(node);
    return known !== undefined && known.instance === state.instance
      ? { ...state, timeline: known.timeline }
      : state;
  }

  /** The position after COMMIT on the write connection: every "could not determine" is an exception. */
  private positionAfterCommit(row: unknown): WalPosition {
    const state = readNodeState(row);
    if (state.inRecovery) {
      throw new Error(`the node ${this.primary.name} is in recovery: it is not the primary`);
    }
    if (state.writePending) {
      throw new Error(
        'a transaction with a write is not committed yet: the position of its commit is unknown',
      );
    }
    if (state.tokenLsn === null || state.timeline === null || state.systemId === null) {
      throw new Error('the position, the timeline or the cluster identifier was not determined');
    }
    return { systemId: state.systemId, timeline: state.timeline, lsn: state.tokenLsn };
  }

  private async queryWithin(executor: SqlQueryExecutor): Promise<readonly unknown[]> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`the node state was not determined within ${this.probeTimeoutMs} ms`)),
        this.probeTimeoutMs,
      );
    });
    try {
      return (await Promise.race([executor.query(PROBE_SQL.STATE), deadline])).rows;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * `work` or `null` if it did not make it by the `deadline` (the monotonic clock) or
   * the router is closed. An already ready value makes it even with an exhausted ceiling;
   * an infinite `deadline` means no timer (`setTimeout(Infinity)` would fire after 1 ms).
   */
  private async within<T>(work: Promise<T>, deadline: number): Promise<{ readonly value: T } | null> {
    if (this.closing.signal.aborted) {
      work.catch(() => undefined);
      return null;
    }
    let timer: NodeJS.Timeout | undefined;
    let abort: (() => void) | undefined;
    const late = new Promise<null>((resolve) => {
      if (Number.isFinite(deadline)) {
        timer = setTimeout(() => resolve(null), Math.max(0, deadline - performance.now()));
      }
      abort = () => resolve(null);
      this.closing.signal.addEventListener('abort', abort, { once: true });
    });
    try {
      return await Promise.race([work.then((value) => ({ value })), late]);
    } finally {
      clearTimeout(timer);
      if (abort !== undefined) {
        this.closing.signal.removeEventListener('abort', abort);
      }
    }
  }

  private connectionOf(name: string): ProbeConnection {
    const connection = this.connections.get(name);
    if (connection === undefined) {
      throw new Error(`no probe connection for the node ${name}`);
    }
    return connection;
  }

  private anyBehind(evaluated: readonly Evaluated<TTarget>[]): boolean {
    return evaluated.some((entry) => entry.reason === EXCLUSION_REASON.behind);
  }

  /** The eligible ones in turn: the load is shared between the replicas that caught up. */
  private pick(evaluated: readonly Evaluated<TTarget>[]): ReplicaNode<TTarget> | null {
    const eligible = evaluated.filter((entry) => entry.reason === null);
    if (eligible.length === 0) {
      return null;
    }
    const chosen = eligible[this.turn % eligible.length];
    this.turn = (this.turn + 1) % Number.MAX_SAFE_INTEGER;
    return chosen?.replica ?? null;
  }

  private exclusionsOf(evaluated: readonly Evaluated<TTarget>[]): Exclusion[] {
    return evaluated.flatMap((entry) =>
      entry.reason === null ? [] : [{ node: entry.node, reason: entry.reason }],
    );
  }

  private toReplica(
    replica: ReplicaNode<TTarget>,
    reason: RouteReason,
    evaluated: readonly Evaluated<TTarget>[],
    polls: number,
    requirement: ReplicaRequirement,
  ): RouteDecision<TTarget> {
    const decision: RouteDecision<TTarget> = {
      role: NODE_ROLE.replica,
      node: replica.name,
      target: replica.target,
      reason,
      excluded: this.exclusionsOf(evaluated),
      catchUpPolls: polls,
      mustConfirm: replica.balanced === true,
    };
    this.requirements.set(decision, requirement);
    return decision;
  }

  private toPrimary(
    reason: RouteReason,
    excluded: readonly Exclusion[],
    polls: number,
  ): RouteDecision<TTarget> {
    return {
      role: NODE_ROLE.primary,
      node: this.primary.name,
      target: this.primary.target,
      reason,
      excluded,
      catchUpPolls: polls,
      mustConfirm: false,
    };
  }

  /** The single point of accounting a decision: counters and the hook — exactly once per `route()`. */
  private decide(decision: RouteDecision<TTarget>): RouteDecision<TTarget> {
    if (decision.role === NODE_ROLE.replica) {
      this.counters.replica += 1;
    } else {
      this.counters.primary += 1;
    }
    this.counters.reasons.set(decision.reason, (this.counters.reasons.get(decision.reason) ?? 0) + 1);
    for (const { reason } of decision.excluded) {
      this.counters.exclusions.set(reason, (this.counters.exclusions.get(reason) ?? 0) + 1);
    }
    notify(() => this.observer.routed, decision as RouteDecision<unknown>);
    return decision;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('ReplicaRouter is closed');
    }
  }
}
