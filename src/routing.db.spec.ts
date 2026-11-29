import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

import { FaultProxy } from '@hoshinotatsuya/fault-kit/tcp';
import { Pool } from 'pg';

import { EXCLUSION_REASON } from './constants/exclusion-reason.constant';
import { NODE_ROLE } from './constants/node-role.constant';
import { REPLICA_SYNC_DEFAULTS } from './constants/replica-sync-defaults.constant';
import { ROUTE_REASON } from './constants/route-reason.constant';
import { parseLsn } from './parse-lsn';
import { ReplicaRouter } from './replica-router';
import { adminQuery } from './testing/admin-query';
import { asRole } from './testing/as-role';
import { createSharedTable } from './testing/create-shared-table';
import { replicationEnv } from './testing/replication-env';
import { setApplyDelay } from './testing/set-apply-delay';
import { SPEC_SECRET } from './testing/spec-secret';
import { waitForReplicas } from './testing/wait-for-replicas';
import { TokenCodec } from './token-codec';
import type { ReplicaRouterOptions } from './types/replica-router-options.type';

/**
 * The cost and the ceilings of routing on a real replication: the probe frequency under
 * lag, merging of concurrent probes, the reason for going to the primary for
 * a fresh token, the time ceiling of `route()`, the lifetime of a token that no
 * replica can satisfy.
 */
jest.setTimeout(60_000);

const env = replicationEnv();
const APP = {
  primary: asRole(env.primary, 'app'),
  r1: asRole(env.replica1, 'app'),
  r2: asRole(env.replica2, 'app'),
};
const AT = 1_700_000_000_000;

let table: string;
let now = 0;
let nextId = 0;
const routers: ReplicaRouter<string>[] = [];
const pools: Pool[] = [];
const proxies: FaultProxy[] = [];

const pool = (url: string): Pool => {
  const created = new Pool({ connectionString: url, max: 2 });
  created.on('error', () => undefined);
  pools.push(created);
  return created;
};

const makeRouter = (options: Partial<ReplicaRouterOptions<string>> = {}): ReplicaRouter<string> => {
  const router = new ReplicaRouter<string>({
    primary: { name: 'primary', connection: APP.primary, target: 'primary' },
    replicas: [
      { name: 'r1', connection: APP.r1, target: 'r1' },
      { name: 'r2', connection: APP.r2, target: 'r2' },
    ],
    secrets: [SPEC_SECRET],
    clock: () => now,
    ...options,
  });
  routers.push(router);
  return router;
};

/** A write and a token on the write connection: COMMIT and the position in one call. */
const writeAndToken = async (router: ReplicaRouter<string>): Promise<{ id: number; token: string }> => {
  nextId += 1;
  const id = nextId;
  const client = await pool(APP.primary).connect();
  try {
    await client.query('BEGIN');
    await client.query(`INSERT INTO ${table} (id) VALUES ($1)`, [id]);
    return { id, token: await router.commitAndIssueToken(client) };
  } finally {
    client.release();
  }
};

const probeCounter = () => {
  const counts = new Map<string, number>();
  return {
    counts,
    probed: (event: { node: string }) => counts.set(event.node, (counts.get(event.node) ?? 0) + 1),
  };
};

beforeAll(async () => {
  table = await createSharedTable(env.primary, [env.replica1, env.replica2]);
});

afterEach(async () => {
  for (const proxy of proxies.splice(0)) {
    proxy.thaw();
    proxy.latency(0);
    await proxy.close();
  }
  await setApplyDelay(env.replica1, null);
  await setApplyDelay(env.replica2, null);
  await waitForReplicas(env.primary, [env.replica1, env.replica2]);
  await Promise.all(routers.splice(0).map((router) => router.close()));
  await Promise.all(pools.splice(0).map((created) => created.end()));
});

describe('the probe frequency', () => {
  it.each([
    ['the reader clock matches the issuer clock', 0],
    ['the reader clock is 5 s behind', -5_000],
    ['the reader clock is 5 s ahead', 5_000],
  ])(
    'a token ahead of lagging replicas: a new probe of a node no more often than minProbeIntervalMs with any number of reads (%s)',
    async (_label, skew) => {
      await setApplyDelay(env.replica1, '1h');
      await setApplyDelay(env.replica2, '1h');
      const writer = makeRouter({ wallClock: () => AT });
      const { token } = await writeAndToken(writer);
      const limited = probeCounter();
      const reader = makeRouter({
        minProbeIntervalMs: 600_000,
        wallClock: () => AT + skew,
        observer: { probed: limited.probed },
      });

      for (let i = 0; i < 200; i += 1) {
        const decision = await reader.route(token);
        expect(decision.role).toBe(NODE_ROLE.primary);
      }
      expect(Object.fromEntries(limited.counts)).toEqual({ r1: 1, r2: 1, primary: 1 });

      // Control: without the frequency ceiling each of the same reads probes both replicas —
      // it is exactly the ceiling that limits, not the cache.
      const unlimited = probeCounter();
      const control = makeRouter({
        minProbeIntervalMs: 0,
        wallClock: () => AT + skew,
        observer: { probed: unlimited.probed },
      });
      for (let i = 0; i < 20; i += 1) {
        await control.route(token);
      }
      expect(unlimited.counts.get('r1')).toBe(20);
      expect(unlimited.counts.get('r2')).toBe(20);
    },
  );

  it.each([
    ['the reader clock matches the issuer clock', 0],
    ['the reader clock is 5 s ahead', 5_000],
  ])(
    'a read right after ITS OWN write: a probe taken before the first encounter with the token is not used even within the frequency ceiling (%s)',
    async (_label, skew) => {
      await setApplyDelay(env.replica1, '1h');
      await setApplyDelay(env.replica2, '1h');
      const writer = makeRouter({ wallClock: () => AT });
      const counter = probeCounter();
      const reader = makeRouter({
        minProbeIntervalMs: 600_000,
        wallClock: () => AT + skew,
        observer: { probed: counter.probed },
      });
      let last = '';
      for (let i = 0; i < 10; i += 1) {
        last = (await writeAndToken(writer)).token;
        expect((await reader.route(last)).role).toBe(NODE_ROLE.primary);
      }
      // Each new token — a fresh probe of each replica for each read.
      expect(counter.counts.get('r1')).toBe(10);
      expect(counter.counts.get('r2')).toBe(10);
      // The same token again — the probes are already after the first encounter with it: there are no new ones.
      for (let i = 0; i < 10; i += 1) {
        await reader.route(last);
      }
      expect(counter.counts.get('r1')).toBe(10);
      expect(counter.counts.get('r2')).toBe(10);
    },
  );

  it('the clocks are shifted by the work itself (each call +1 s) and diverge between the writer and the reader: the frequency ceiling holds, a token of its own timeline and "without a position" do not age', async () => {
    await setApplyDelay(env.replica1, '1h');
    await setApplyDelay(env.replica2, '1h');
    let writerWall = AT;
    let readerWall = AT - 30_000;
    const writer = makeRouter({ wallClock: () => (writerWall += 1_000) });
    const { token } = await writeAndToken(writer);
    const unresolved = await writer.issueToken(pool(APP.r1));
    const counter = probeCounter();
    const reader = makeRouter({
      minProbeIntervalMs: 600_000,
      tokenTtlMs: 60_000,
      wallClock: () => (readerWall += 1_000),
      observer: { probed: counter.probed },
    });
    const reasons = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      reasons.add((await reader.route(token)).reason);
      reasons.add((await reader.route(unresolved)).reason);
    }
    // The reader clock went 171 s ahead (a call at creation — the clock check — and on
    // each read with a position): the token age is long past tokenTtlMs.
    expect(readerWall - AT).toBe(171_000);
    expect([...reasons].sort()).toEqual(
      [ROUTE_REASON.noReplicaEligible, ROUTE_REASON.tokenUnresolved].sort(),
    );
    expect(reader.stats().expiredTokens).toBe(0);
    expect(counter.counts.get('r1')).toBe(1);
    expect(counter.counts.get('r2')).toBe(1);
  });

  it('concurrent reads wait for ONE probe of a node', async () => {
    await setApplyDelay(env.replica1, '1h');
    await setApplyDelay(env.replica2, '1h');
    const counter = probeCounter();
    const router = makeRouter({ minProbeIntervalMs: 0, observer: { probed: counter.probed } });
    const { token } = await writeAndToken(router);

    const decisions = await Promise.all(Array.from({ length: 20 }, () => router.route(token)));
    expect(decisions.map((decision) => decision.role)).toEqual(
      Array.from({ length: 20 }, () => NODE_ROLE.primary),
    );
    expect(Object.fromEntries(counter.counts)).toEqual({ r1: 1, r2: 1, primary: 1 });
  });
});

describe('the reason for going to the primary', () => {
  it.each([
    ['the default frequency ceiling', {}],
    [
      'the primary is not re-probed (the frequency ceiling is longer than the spec)',
      { minProbeIntervalMs: 600_000 },
    ],
  ])(
    'a fresh legitimate token, the replicas lag, the primary cache is older than the token — no-replica-eligible, not "the token is ahead of the primary" (%s)',
    async (_label, options) => {
      await setApplyDelay(env.replica1, '1h');
      await setApplyDelay(env.replica2, '1h');
      const router = makeRouter(options);
      // The primary state in the cache is taken BEFORE the write (the cache clock stands still: it does not expire).
      expect((await router.route()).role).toBe(NODE_ROLE.replica);
      const { token } = await writeAndToken(router);

      const decision = await router.route(token);
      expect(decision.role).toBe(NODE_ROLE.primary);
      expect(decision.reason).toBe(ROUTE_REASON.noReplicaEligible);
      expect([...decision.excluded].sort((a, b) => a.node.localeCompare(b.node))).toEqual([
        { node: 'r1', reason: EXCLUSION_REASON.behind },
        { node: 'r2', reason: EXCLUSION_REASON.behind },
      ]);
    },
  );

  it('the token really is ahead of the primary, and the cache has an old primary state: a fresh probe confirms token-ahead-of-primary', async () => {
    // The frequency ceiling is removed: a fresh primary probe does not depend on how much time passed since the previous one.
    const router = makeRouter({ wallClock: () => AT, minProbeIntervalMs: 0 });
    expect((await router.route()).role).toBe(NODE_ROLE.replica);
    const [row] = await adminQuery<{ id: string; lsn: string }>(
      env.primary,
      'SELECT system_identifier::text AS id, pg_current_wal_insert_lsn()::text AS lsn FROM pg_control_system()',
    );
    const future = new TokenCodec([SPEC_SECRET]).encode(
      { systemId: row?.id ?? '', timeline: 1, lsn: parseLsn(row?.lsn ?? '') + parseLsn('1/0') },
      AT,
    );
    const decision = await router.route(future);
    expect(decision.role).toBe(NODE_ROLE.primary);
    expect(decision.reason).toBe(ROUTE_REASON.tokenAheadOfPrimary);
  });
});

describe('the memory of token positions', () => {
  /**
   * `count` positions behind the primary, but ahead of replicas with an apply delay:
   * the replicas will not apply the first commit after the delay is enabled, and positions after its
   * end are unreachable for them (they replay other WAL records without a delay).
   */
  const positionsBehindPrimary = async (count: number): Promise<(offset: number) => string> => {
    await setApplyDelay(env.replica1, '1h');
    await setApplyDelay(env.replica2, '1h');
    await adminQuery(env.primary, "SELECT pg_logical_emit_message(true, 'spec', 'barrier')");
    const [row] = await adminQuery<{ id: string; lsn: string }>(
      env.primary,
      'SELECT system_identifier::text AS id, pg_current_wal_insert_lsn()::text AS lsn FROM pg_control_system()',
    );
    // The primary goes ahead by more than `count` bytes: the token positions are behind it.
    await adminQuery(
      env.primary,
      `SELECT pg_logical_emit_message(false, 'spec', repeat('x', ${count + 4_096}))`,
    );
    const codec = new TokenCodec([SPEC_SECRET]);
    const base = parseLsn(row?.lsn ?? '');
    return (offset: number) =>
      codec.encode({ systemId: row?.id ?? '', timeline: 1, lsn: base + BigInt(offset % count) }, AT + offset);
  };

  it('2000 different tokens over 100 positions round-robin, twice: one replica probe per position, not per read', async () => {
    const tokenAt = await positionsBehindPrimary(100);
    const counter = probeCounter();
    const router = makeRouter({
      wallClock: () => AT,
      minProbeIntervalMs: 600_000,
      observer: { probed: counter.probed },
    });
    const reasons = new Set<string>();
    for (let i = 0; i < 4_000; i += 1) {
      reasons.add((await router.route(tokenAt(i % 2_000))).reason);
    }
    expect([...reasons]).toEqual([ROUTE_REASON.noReplicaEligible]);
    // Each new position — a fresh probe of each replica (one taken earlier says nothing
    // about it); a repeated encounter — the cache. A key by the token string (2000 > the memory)
    // would give a probe on each read.
    expect(counter.counts.get('r1')).toBe(100);
    expect(counter.counts.get('r2')).toBe(100);
  });

  it('LRU: a hot position under a stream of new ones larger than POSITION_MEMORY costs no probes (an evicted one — one extra)', async () => {
    const tokenAt = await positionsBehindPrimary(REPLICA_SYNC_DEFAULTS.POSITION_MEMORY * 2 + 2);
    const counter = probeCounter();
    const router = makeRouter({
      wallClock: () => AT,
      minProbeIntervalMs: 600_000,
      observer: { probed: counter.probed },
    });
    const hot = tokenAt(0);
    await router.route(hot);
    const hotProbes: number[] = [];
    for (let i = 1; i <= REPLICA_SYNC_DEFAULTS.POSITION_MEMORY * 2; i += 1) {
      await router.route(tokenAt(i));
      if (i % 100 === 0) {
        const before = counter.counts.get('r1') ?? 0;
        await router.route(hot);
        hotProbes.push((counter.counts.get('r1') ?? 0) - before);
      }
    }
    expect(hotProbes).toEqual(Array.from({ length: hotProbes.length }, () => 0));
    expect(hotProbes.length).toBe(20);
    // Control: a new position still costs a fresh probe — the memory does not "remember everything".
    const before = counter.counts.get('r1') ?? 0;
    await router.route(tokenAt(REPLICA_SYNC_DEFAULTS.POSITION_MEMORY * 2 + 1));
    expect((counter.counts.get('r1') ?? 0) - before).toBe(1);
  });
});

describe('the cache clock', () => {
  it('the default clock (performance.now): the cache lives stateTtlMs and expires — the next route() probes again', async () => {
    const counter = probeCounter();
    const router = new ReplicaRouter<string>({
      primary: { name: 'primary', connection: APP.primary, target: 'primary' },
      replicas: [
        { name: 'r1', connection: APP.r1, target: 'r1' },
        { name: 'r2', connection: APP.r2, target: 'r2' },
      ],
      secrets: [SPEC_SECRET],
      stateTtlMs: 200,
      observer: { probed: counter.probed },
    });
    routers.push(router);
    await router.route();
    await router.route();
    expect(Object.fromEntries(counter.counts)).toEqual({ primary: 1, r1: 1, r2: 1 });
    await sleep(400);
    await router.route();
    expect(Object.fromEntries(counter.counts)).toEqual({ primary: 2, r1: 2, r2: 2 });
  });

  it('the cache clock stepped back by an hour: the replica pause is noticed, not hidden by an eternal cache', async () => {
    let back = 0;
    let clockNow = 1_000_000_000;
    const router = makeRouter({
      clock: () => clockNow - back,
      replicas: [{ name: 'r1', connection: APP.r1, target: 'r1' }],
    });
    expect((await router.route()).node).toBe('r1');
    back = 3_600_000;
    await adminQuery(env.replica1, 'SELECT pg_wal_replay_pause()');
    try {
      clockNow += 1;
      const decision = await router.route();
      expect(decision.role).toBe(NODE_ROLE.primary);
      expect(decision.excluded).toEqual([{ node: 'r1', reason: EXCLUSION_REASON.paused }]);
    } finally {
      await adminQuery(env.replica1, 'SELECT pg_wal_replay_resume()');
    }
  });
});

describe('the time ceiling of route()', () => {
  it('a slow replica and a frozen primary: route() fits into waitForCatchUpMs + probeTimeoutMs', async () => {
    const WAIT = 500;
    const PROBE = 1_000;
    await setApplyDelay(env.replica1, '1h');
    const replica = new URL(env.replica1);
    const primary = new URL(env.primary);
    const replicaProxy = await FaultProxy.start({ host: replica.hostname, port: Number(replica.port) });
    const primaryProxy = await FaultProxy.start({ host: primary.hostname, port: Number(primary.port) });
    proxies.push(replicaProxy, primaryProxy);
    const via = (proxy: FaultProxy, url: string): string => {
      const parsed = new URL(url);
      parsed.hostname = '127.0.0.1';
      parsed.port = String(proxy.port);
      return parsed.toString();
    };
    const router = makeRouter({
      primary: { name: 'primary', connection: via(primaryProxy, APP.primary), target: 'primary' },
      replicas: [{ name: 'r1', connection: via(replicaProxy, APP.r1), target: 'r1' }],
      waitForCatchUpMs: WAIT,
      probeTimeoutMs: PROBE,
    });
    // The probe connections are established before the failure.
    await router.route();
    const { token } = await writeAndToken(router);
    now += 10_000;
    replicaProxy.latency(450);
    primaryProxy.freeze();

    const started = performance.now();
    const decision = await router.route(token);
    const elapsed = performance.now() - started;

    expect(decision.role).toBe(NODE_ROLE.primary);
    // A replica probe ≈ 900 ms (450 ms each way) — within the probe ceiling, but a poll
    // started during the wait would end 1.8 s after the start. A 200 ms margin is for
    // a busy machine; without a ceiling it came out ≈ 2800 ms (a poll after the end of the wait and
    // a probe of the frozen primary on top of it).
    expect(elapsed).toBeLessThan(WAIT + PROBE + 200);
  });
});

describe('the lifetime of a token that after a failover no replica can satisfy', () => {
  const systemId = async (): Promise<string> => {
    const [row] = await adminQuery<{ id: string }>(
      env.primary,
      'SELECT system_identifier::text AS id FROM pg_control_system()',
    );
    return row?.id ?? '';
  };

  it('"another timeline", "another cluster", "ahead of the primary" hold the primary for tokenTtlMs, then a read as without a token', async () => {
    let wall = AT;
    // The frequency ceiling is removed: "ahead of the primary" is named by a fresh primary probe, not by
    // a state taken by a neighbouring read a millisecond ago.
    const router = makeRouter({ wallClock: () => wall, tokenTtlMs: 60_000, minProbeIntervalMs: 0 });
    const codec = new TokenCodec([SPEC_SECRET]);
    const id = await systemId();
    const [row] = await adminQuery<{ lsn: string }>(
      env.primary,
      'SELECT pg_current_wal_insert_lsn()::text AS lsn',
    );
    const tokens = [
      [codec.encode({ systemId: id, timeline: 99, lsn: 0n }, AT), ROUTE_REASON.tokenOtherTimeline],
      [codec.encode({ systemId: '1', timeline: 1, lsn: 0n }, AT), ROUTE_REASON.tokenForeign],
      [
        codec.encode({ systemId: id, timeline: 1, lsn: parseLsn(row?.lsn ?? '') + parseLsn('1/0') }, AT),
        ROUTE_REASON.tokenAheadOfPrimary,
      ],
    ] as const;

    wall = AT + 60_000;
    for (const [token, reason] of tokens) {
      expect(await router.route(token)).toMatchObject({ role: NODE_ROLE.primary, reason });
    }
    expect(router.stats().expiredTokens).toBe(0);

    wall = AT + 60_001;
    for (const [token] of tokens) {
      expect(await router.route(token)).toMatchObject({
        role: NODE_ROLE.replica,
        reason: ROUTE_REASON.replicaWithinLag,
      });
    }
    expect(router.stats().expiredTokens).toBe(3);
  });

  it('an expired token "ahead of the primary" expires under the frequency ceiling too: one primary probe after the first encounter, then the cache', async () => {
    let wall = AT;
    const counter = probeCounter();
    const router = makeRouter({
      wallClock: () => wall,
      minProbeIntervalMs: 600_000,
      observer: { probed: counter.probed },
    });
    // The primary state in the cache (the cache clock stands still) was taken BEFORE the first encounter with the token:
    // "ahead" is not proven by it — a probe started after it is needed.
    expect((await router.route()).role).toBe(NODE_ROLE.replica);
    expect(counter.counts.get('primary')).toBe(1);
    const [row] = await adminQuery<{ lsn: string }>(
      env.primary,
      'SELECT pg_current_wal_insert_lsn()::text AS lsn',
    );
    const future = new TokenCodec([SPEC_SECRET]).encode(
      { systemId: await systemId(), timeline: 1, lsn: parseLsn(row?.lsn ?? '') + parseLsn('1/0') },
      AT,
    );
    wall = AT + 600_000;
    const decisions = [];
    for (let i = 0; i < 50; i += 1) {
      decisions.push(await router.route(future));
    }
    expect(decisions.map((decision) => decision.reason)).toEqual(
      Array.from({ length: 50 }, () => ROUTE_REASON.replicaWithinLag),
    );
    expect(router.stats().expiredTokens).toBe(50);
    expect(counter.counts.get('primary')).toBe(2);
  });

  it('a token "without a position" does not age: the primary however long after, even if the replica is within the lag ceiling', async () => {
    await setApplyDelay(env.replica1, '1h');
    await setApplyDelay(env.replica2, '1h');
    let wall = AT;
    const router = makeRouter({ wallClock: () => wall, tokenTtlMs: 60_000 });
    const unresolved = await router.issueToken(pool(APP.r1));
    expect(new TokenCodec([SPEC_SECRET]).decode(unresolved)).toEqual({ kind: 'unresolved', issuedAt: AT });
    // A write that is not on the replicas (an apply delay) — the lag is smaller than the ceiling.
    await writeAndToken(router);
    expect((await router.route()).role).toBe(NODE_ROLE.replica);
    for (const age of [60_001, 3_600_000]) {
      wall = AT + age;
      expect(await router.route(unresolved)).toMatchObject({
        role: NODE_ROLE.primary,
        reason: ROUTE_REASON.tokenUnresolved,
      });
    }
    expect(router.stats().expiredTokens).toBe(0);
  });

  it('an expired token of its own timeline is still checked by position, not by lag', async () => {
    let wall = AT;
    const router = makeRouter({ wallClock: () => wall, tokenTtlMs: 1_000 });
    await setApplyDelay(env.replica1, '1h');
    await setApplyDelay(env.replica2, '1h');
    const { token } = await writeAndToken(router);
    wall = AT + 600_000;

    // The replicas did not replay the token write: without a token they would fit (the lag
    // is smaller than the ceiling), with a token they would not, however old it is.
    const decision = await router.route(token);
    expect(decision.role).toBe(NODE_ROLE.primary);
    expect(decision.reason).toBe(ROUTE_REASON.noReplicaEligible);
    expect(router.stats().expiredTokens).toBe(0);
    const withoutToken = await router.route();
    expect(withoutToken.role).toBe(NODE_ROLE.replica);
  });
});
