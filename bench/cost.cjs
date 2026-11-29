'use strict';
/**
 * A measurement of the routing cost on a real replication (a primary + 2 replicas):
 * how much the state probe costs, how many probes there are per read in different
 * scenarios and how much route() adds to a read.
 *
 * Run: pnpm build && scripts/with-replication.sh node bench/cost.cjs
 * The role is app (pg_monitor), as for the application. The numbers are for this machine and docker
 * on it: what matters are the ratios (probes per read, the share of the read), not the absolute ms.
 */
const { performance } = require('node:perf_hooks');
const { Client, Pool } = require('pg');
const { ReplicaRouter, PROBE_SQL } = require('../dist');

const asApp = (url) => {
  const parsed = new URL(url);
  parsed.username = 'app';
  parsed.password = 'app';
  return parsed.toString();
};
const PRIMARY = asApp(process.env.PG_PRIMARY_URL);
const R1 = asApp(process.env.PG_REPLICA1_URL);
const R2 = asApp(process.env.PG_REPLICA2_URL);

const SECRET = 'bench-secret-0123456789abcdefghijklmnop';

const quantiles = (samples) => {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return { p50: at(0.5).toFixed(3), p99: at(0.99).toFixed(3) };
};

const timed = async (count, work) => {
  const samples = [];
  for (let i = 0; i < count; i += 1) {
    const started = performance.now();
    await work(i);
    samples.push(performance.now() - started);
  }
  return quantiles(samples);
};

async function main() {
  const admin = new Client({ connectionString: process.env.PG_PRIMARY_URL });
  await admin.connect();
  await admin.query('CREATE TABLE IF NOT EXISTS bench (id integer PRIMARY KEY, note text)');
  await admin.query('GRANT SELECT, INSERT ON bench TO app');
  await admin.query('INSERT INTO bench SELECT g, md5(g::text) FROM generate_series(1, 1000) g ON CONFLICT DO NOTHING');
  await admin.end();
  await new Promise((resolve) => setTimeout(resolve, 500));

  const primary = new Pool({ connectionString: PRIMARY, max: 4 });
  const replica = new Pool({ connectionString: R1, max: 4 });
  const probe = new Client({ connectionString: R1 });
  await probe.connect();
  const out = {};

  out.readOnReplica = await timed(2000, (i) => replica.query('SELECT note FROM bench WHERE id = $1', [(i % 1000) + 1]));
  out.probeQuery = await timed(2000, () => probe.query(PROBE_SQL.STATE));

  const makeRouter = (options = {}) =>
    new ReplicaRouter({
      primary: { name: 'primary', connection: PRIMARY, target: primary },
      replicas: [
        { name: 'r1', connection: R1, target: replica },
        { name: 'r2', connection: R2, target: replica },
      ],
      secrets: [SECRET],
      ...options,
    });

  // 1. Reads with one and the same (old) token: the position is in the cache — almost no probes.
  {
    const router = makeRouter();
    const token = await router.issueToken(primary);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const route = await timed(5000, () => router.route(token));
    const stats = router.stats();
    out.sameToken = { route, reads: 5000, probes: stats.probes.ok, probesPerRead: (stats.probes.ok / 5000).toFixed(4), toReplica: stats.reads.replica };
    await router.close();
  }

  // 1b. The same token, but the reads are stretched over ~3 s (a 1 ms pause): probes once per cache ceiling, not per read.
  {
    const router = makeRouter();
    const token = await router.issueToken(primary);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const started = performance.now();
    await timed(2000, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      await router.route(token);
    });
    const seconds = (performance.now() - started) / 1000;
    const stats = router.stats();
    out.sameTokenSpread = { reads: 2000, seconds: seconds.toFixed(2), probes: stats.probes.ok, probesPerSecond: (stats.probes.ok / seconds).toFixed(1), probesPerRead: (stats.probes.ok / 2000).toFixed(4) };
    await router.close();
  }

  // 2. Write → read with a NEW token each time: the position is ahead of the cache — a fresh probe of the replicas.
  //    Twice: with the default probe frequency ceiling and without it (minProbeIntervalMs: 0).
  for (const [label, options] of [['writeThenRead', {}], ['writeThenReadNoProbeCeiling', { minProbeIntervalMs: 0 }]]) {
    const router = makeRouter(options);
    let id = label === 'writeThenRead' ? 10_000 : 20_000;
    const route = await timed(1000, async () => {
      id += 1;
      const client = await primary.connect();
      try {
        await client.query('INSERT INTO bench (id, note) VALUES ($1, $2)', [id, 'w']);
        const token = await router.issueToken(client);
        await router.route(token);
      } finally {
        client.release();
      }
    });
    const stats = router.stats();
    out[label] = {
      writeTokenAndRoute: route,
      reads: 1000,
      probes: stats.probes.ok,
      probesPerRead: (stats.probes.ok / 1000).toFixed(3),
      toReplica: stats.reads.replica,
      toPrimary: stats.reads.primary,
      reasons: stats.reasons,
      exclusions: stats.exclusions,
    };
    await router.close();
  }

  // 2b. A storm: the replicas lag (an apply delay), 50 parallel streams read with a token
  //     2 s ahead of them. Probes per second — with the default frequency ceiling and without it.
  {
    const ADMIN_R1 = process.env.PG_REPLICA1_URL;
    const ADMIN_R2 = process.env.PG_REPLICA2_URL;
    const admin = async (url, text) => {
      const client = new Client({ connectionString: url });
      await client.connect();
      try {
        await client.query(text);
      } finally {
        await client.end();
      }
    };
    for (const url of [ADMIN_R1, ADMIN_R2]) {
      await admin(url, "ALTER SYSTEM SET recovery_min_apply_delay = '1h'");
      await admin(url, 'SELECT pg_reload_conf()');
    }
    for (const [label, options] of [['stormDefault', {}], ['stormNoProbeCeiling', { minProbeIntervalMs: 0 }]]) {
      let probes = 0;
      const router = makeRouter({ ...options, observer: { probed: () => { probes += 1; } } });
      const client = await primary.connect();
      let token;
      try {
        await client.query('BEGIN');
        await client.query('INSERT INTO bench (id, note) VALUES ($1, $2)', [label === 'stormDefault' ? 90_001 : 90_002, 's']);
        token = await router.commitAndIssueToken(client);
      } finally {
        client.release();
      }
      const started = performance.now();
      let reads = 0;
      await Promise.all(
        Array.from({ length: 50 }, async () => {
          while (performance.now() - started < 2_000) {
            await router.route(token);
            reads += 1;
          }
        }),
      );
      const seconds = (performance.now() - started) / 1000;
      out[label] = { reads, seconds: seconds.toFixed(2), probes, probesPerSecond: (probes / seconds).toFixed(0), probesPerRead: (probes / reads).toFixed(4) };
      await router.close();
    }
    for (const url of [ADMIN_R1, ADMIN_R2]) {
      await admin(url, 'ALTER SYSTEM RESET recovery_min_apply_delay');
      await admin(url, 'SELECT pg_reload_conf()');
    }
  }

  // 3. Without a token: a probe of the primary and the replicas once per cache ceiling (250 ms).
  {
    const router = makeRouter();
    const started = performance.now();
    const route = await timed(5000, () => router.route());
    const seconds = (performance.now() - started) / 1000;
    const stats = router.stats();
    out.noToken = { route, reads: 5000, seconds: seconds.toFixed(2), probes: stats.probes.ok, probesPerRead: (stats.probes.ok / 5000).toFixed(4), toReplica: stats.reads.replica };
    await router.close();
  }

  // 4. Without a cache (a 1 ms ceiling): each route() means probes. This is exactly "an extra query per read".
  {
    const router = new ReplicaRouter({
      primary: { name: 'primary', connection: PRIMARY, target: primary },
      replicas: [{ name: 'r1', connection: R1, target: replica }],
      secrets: [SECRET],
      stateTtlMs: 1,
    });
    const token = await router.issueToken(primary);
    let reads = 0;
    const route = await timed(2000, async () => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      await router.route(token);
      reads += 1;
    });
    const stats = router.stats();
    out.noCache = { routeIncl2msPause: route, reads, probes: stats.probes.ok, probesPerRead: (stats.probes.ok / reads).toFixed(3) };
    await router.close();
  }

  await probe.end();
  await primary.end();
  await replica.end();
  console.log(JSON.stringify(out, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
