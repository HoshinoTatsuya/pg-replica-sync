import { setTimeout as sleep } from 'node:timers/promises';

import { FaultProxy } from '@hoshinotatsuya/fault-kit/tcp';
import { Pool } from 'pg';

import { NODE_ROLE } from './constants/node-role.constant';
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
 * Token expiry — only by a PROVEN unsatisfiability. A legitimate fresh
 * token of its own timeline does not expire either with a shift of the reader clock, or with a small
 * `tokenTtlMs`, or with a primary cache taken BEFORE the write (the reader is warmed up
 * by a read without a token) — otherwise the read would go as without a token to a replica with
 * an apply delay, where there is no write. A twin: the token really is ahead of the
 * primary — it expires, and by a primary probe started after the first encounter with it.
 */
jest.setTimeout(90_000);

const env = replicationEnv();
const APP = {
  primary: asRole(env.primary, 'app'),
  r1: asRole(env.replica1, 'app'),
  r2: asRole(env.replica2, 'app'),
};
/** The decision node → the superuser address: whether the write is visible where the read went. */
const ADMIN_URL: Readonly<Record<string, string>> = {
  primary: env.primary,
  r1: env.replica1,
  r2: env.replica2,
};
const SKEW_MS = 120_000;
const ROUNDS = 20;

let table: string;
let nextId = 0;
let now = 0;
const routers: ReplicaRouter<string>[] = [];
const pools: Pool[] = [];
const proxies: FaultProxy[] = [];

const makeRouter = (options: Partial<ReplicaRouterOptions<string>> = {}): ReplicaRouter<string> => {
  const router = new ReplicaRouter<string>({
    primary: { name: 'primary', connection: APP.primary, target: 'primary' },
    replicas: [
      { name: 'r1', connection: APP.r1, target: 'r1' },
      { name: 'r2', connection: APP.r2, target: 'r2' },
    ],
    secrets: [SPEC_SECRET],
    ...options,
  });
  routers.push(router);
  return router;
};

const writer = (): Pool => {
  const created = new Pool({ connectionString: APP.primary, max: 1 });
  created.on('error', () => undefined);
  pools.push(created);
  return created;
};

const writeAndToken = async (
  router: ReplicaRouter<string>,
  via: Pool,
): Promise<{ id: number; token: string }> => {
  nextId += 1;
  const id = nextId;
  const client = await via.connect();
  try {
    await client.query('BEGIN');
    await client.query(`INSERT INTO ${table} (id) VALUES ($1)`, [id]);
    return { id, token: await router.commitAndIssueToken(client) };
  } finally {
    client.release();
  }
};

const visibleOn = async (node: string, id: number): Promise<boolean> => {
  const url = ADMIN_URL[node];
  if (url === undefined) {
    throw new Error(`unknown node ${node}`);
  }
  return (await adminQuery(url, `SELECT 1 FROM ${table} WHERE id = ${id}`)).length === 1;
};

const futureToken = async (issuedAt: number): Promise<string> => {
  const [row] = await adminQuery<{ id: string; lsn: string }>(
    env.primary,
    'SELECT system_identifier::text AS id, pg_current_wal_insert_lsn()::text AS lsn FROM pg_control_system()',
  );
  return new TokenCodec([SPEC_SECRET]).encode(
    { systemId: row?.id ?? '', timeline: 1, lsn: parseLsn(row?.lsn ?? '') + parseLsn('1/0') },
    issuedAt,
  );
};

beforeAll(async () => {
  table = await createSharedTable(env.primary, [env.replica1, env.replica2]);
});

beforeEach(async () => {
  // The replicas receive WAL but apply commits after an hour: the lag in bytes is
  // within the ceiling, and a read without a token fits them, but the write is not there.
  await setApplyDelay(env.replica1, '1h');
  await setApplyDelay(env.replica2, '1h');
});

afterEach(async () => {
  for (const proxy of proxies.splice(0)) {
    proxy.latency(0);
    await proxy.close();
  }
  await Promise.all(routers.splice(0).map((router) => router.close()));
  await Promise.all(pools.splice(0).map((created) => created.end()));
  await setApplyDelay(env.replica1, null);
  await setApplyDelay(env.replica2, null);
  await waitForReplicas(env.primary, [env.replica1, env.replica2]);
});

describe('a legitimate fresh token does not expire by a primary cache taken before the write', () => {
  it.each<[string, Partial<ReplicaRouterOptions<string>>, number]>([
    ['the clocks match, the defaults (control)', {}, 0],
    ['the reader clock is 120 s ahead, the defaults', { wallClock: () => Date.now() + SKEW_MS }, 0],
    ['the reader clock is 120 s behind, the defaults', { wallClock: () => Date.now() - SKEW_MS }, 0],
    [
      'the reader clock is 120 s ahead, minProbeIntervalMs 1000',
      { wallClock: () => Date.now() + SKEW_MS, minProbeIntervalMs: 1_000 },
      0,
    ],
    [
      'the reader clock is 120 s ahead, the primary cache does not age and is not re-probed',
      { wallClock: () => Date.now() + SKEW_MS, minProbeIntervalMs: 600_000, clock: () => now },
      0,
    ],
    ['tokenTtlMs 1', { tokenTtlMs: 1 }, 0],
    ['tokenTtlMs 1, minProbeIntervalMs 1000', { tokenTtlMs: 1, minProbeIntervalMs: 1_000 }, 0],
    [
      'tokenTtlMs 200, stateTtlMs 1000, minProbeIntervalMs 1000, a read after 250 ms',
      { tokenTtlMs: 200, stateTtlMs: 1_000, minProbeIntervalMs: 1_000 },
      250,
    ],
  ])(
    '%s: each read goes to the primary, the write is visible there, not a single expiry',
    async (_label, options, pauseMs) => {
      const issuer = makeRouter({ replicas: [] });
      const via = writer();
      const reader = makeRouter(options);
      const decisions: string[] = [];
      const invisible: number[] = [];
      for (let i = 0; i < ROUNDS; i += 1) {
        // A read without a token of a neighbouring request: the primary state in the cache is from BEFORE the write.
        expect((await reader.route()).role).toBe(NODE_ROLE.replica);
        const { id, token } = await writeAndToken(issuer, via);
        if (pauseMs > 0) {
          await sleep(pauseMs);
        }
        const decision = await reader.route(token);
        decisions.push(`${decision.role}:${decision.reason}`);
        if (!(await visibleOn(decision.node, id))) {
          invisible.push(id);
        }
      }
      expect(invisible).toEqual([]);
      expect(new Set(decisions)).toEqual(new Set([`${NODE_ROLE.primary}:${ROUTE_REASON.noReplicaEligible}`]));
      expect(reader.stats().expiredTokens).toBe(0);
    },
  );

  it('a primary probe started before the write and still running does not prove "ahead of the primary": it is waited for and the primary is probed again', async () => {
    const primary = new URL(env.primary);
    const proxy = await FaultProxy.start({ host: primary.hostname, port: Number(primary.port) });
    proxies.push(proxy);
    const slowPrimary = new URL(APP.primary);
    slowPrimary.hostname = '127.0.0.1';
    slowPrimary.port = String(proxy.port);
    const issuer = makeRouter({ replicas: [] });
    const via = writer();
    const probedPrimary: number[] = [];
    const reader = makeRouter({
      primary: { name: 'primary', connection: slowPrimary.toString(), target: 'primary' },
      wallClock: () => Date.now() + SKEW_MS,
      clock: () => now,
      observer: {
        probed: (event) => {
          if (event.node === 'primary') {
            probedPrimary.push(1);
          }
        },
      },
    });
    // The probe connections are established; after that each chunk to the primary takes 150 ms.
    expect((await reader.route()).role).toBe(NODE_ROLE.replica);
    proxy.latency(150);
    now += 10_000;
    const warm = reader.route();
    // The primary probe of a neighbouring read left BEFORE the write and is still running.
    await sleep(20);
    const { id, token } = await writeAndToken(issuer, via);
    const decision = await reader.route(token);
    await warm;
    expect(decision).toMatchObject({ role: NODE_ROLE.primary, reason: ROUTE_REASON.noReplicaEligible });
    expect(await visibleOn(decision.node, id)).toBe(true);
    expect(reader.stats().expiredTokens).toBe(0);
    // The first one (the warm-up) + the one running before the write + a fresh one after the first encounter with the position.
    expect(probedPrimary.length).toBe(3);
  });
});

describe('a twin: the token really is ahead of the primary — it expires', () => {
  it('the reader clock is 120 s ahead, the primary cache was taken earlier: it expires by a fresh primary probe, one per position', async () => {
    const probedPrimary: number[] = [];
    const reader = makeRouter({
      wallClock: () => Date.now() + SKEW_MS,
      minProbeIntervalMs: 600_000,
      clock: () => now,
      observer: {
        probed: (event) => {
          if (event.node === 'primary') {
            probedPrimary.push(1);
          }
        },
      },
    });
    expect((await reader.route()).role).toBe(NODE_ROLE.replica);
    expect(probedPrimary.length).toBe(1);
    const future = await futureToken(Date.now());
    const decisions = [];
    for (let i = 0; i < 20; i += 1) {
      decisions.push(await reader.route(future));
    }
    expect(decisions.map((decision) => decision.reason)).toEqual(
      Array.from({ length: 20 }, () => ROUTE_REASON.replicaWithinLag),
    );
    expect(reader.stats().expiredTokens).toBe(20);
    // The primary cache was taken before the first encounter with the position — one fresh probe, then the cache.
    expect(probedPrimary.length).toBe(2);
  });

  it('a primary probe started before the first encounter and still running: waited for — and the expiry by the same read, by the next probe', async () => {
    const primary = new URL(env.primary);
    const proxy = await FaultProxy.start({ host: primary.hostname, port: Number(primary.port) });
    proxies.push(proxy);
    const slowPrimary = new URL(APP.primary);
    slowPrimary.hostname = '127.0.0.1';
    slowPrimary.port = String(proxy.port);
    const reader = makeRouter({
      primary: { name: 'primary', connection: slowPrimary.toString(), target: 'primary' },
      wallClock: () => Date.now() + SKEW_MS,
      clock: () => now,
    });
    expect((await reader.route()).role).toBe(NODE_ROLE.replica);
    const future = await futureToken(Date.now());
    proxy.latency(150);
    now += 10_000;
    const warm = reader.route();
    await sleep(20);
    const decision = await reader.route(future);
    await warm;
    expect(decision.reason).toBe(ROUTE_REASON.replicaWithinLag);
    expect(reader.stats().expiredTokens).toBe(1);
  });

  it('another timeline, expired, the primary cache was taken before the first encounter and is "not ahead": the proof is obtained by a probe — it expires by the same read', async () => {
    const probedPrimary: number[] = [];
    const reader = makeRouter({
      minProbeIntervalMs: 600_000,
      clock: () => now,
      observer: {
        probed: (event) => {
          if (event.node === 'primary') {
            probedPrimary.push(1);
          }
        },
      },
    });
    expect((await reader.route()).role).toBe(NODE_ROLE.replica);
    const [row] = await adminQuery<{ id: string }>(
      env.primary,
      'SELECT system_identifier::text AS id FROM pg_control_system()',
    );
    // Position 0 is "behind" any primary state: the cache by itself does not ask for a probe.
    const otherTimeline = new TokenCodec([SPEC_SECRET]).encode(
      { systemId: row?.id ?? '', timeline: 99, lsn: 0n },
      Date.now() - 3_600_000,
    );
    const decision = await reader.route(otherTimeline);
    expect(decision.reason).toBe(ROUTE_REASON.replicaWithinLag);
    expect(reader.stats().expiredTokens).toBe(1);
    expect(probedPrimary.length).toBe(2);
  });

  it('the same token without a clock shift, younger than tokenTtlMs: the primary with the reason token-ahead-of-primary, does not expire', async () => {
    const reader = makeRouter({ clock: () => now, minProbeIntervalMs: 600_000 });
    expect((await reader.route()).role).toBe(NODE_ROLE.replica);
    const decision = await reader.route(await futureToken(Date.now()));
    expect(decision).toMatchObject({ role: NODE_ROLE.primary, reason: ROUTE_REASON.tokenAheadOfPrimary });
    expect(reader.stats().expiredTokens).toBe(0);
  });
});
