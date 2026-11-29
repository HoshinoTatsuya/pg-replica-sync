import { randomUUID } from 'node:crypto';

import { Client, Pool } from 'pg';

import { EXCLUSION_REASON } from './constants/exclusion-reason.constant';
import { NODE_ROLE } from './constants/node-role.constant';
import { PROBE_SQL } from './constants/probe-sql.constant';
import { ROUTE_REASON } from './constants/route-reason.constant';
import { readNodeState } from './read-node-state';
import { ReplicaRouter } from './replica-router';
import { adminQuery } from './testing/admin-query';
import { asRole } from './testing/as-role';
import { createSharedTable } from './testing/create-shared-table';
import { replicationEnv } from './testing/replication-env';
import { setApplyDelay } from './testing/set-apply-delay';
import { SPEC_SECRET } from './testing/spec-secret';
import { stopWalReceiver } from './testing/stop-wal-receiver';
import { SwitchingProxy } from './testing/switching-proxy';
import { terminateBackends } from './testing/terminate-backends';
import { untilChanged } from './testing/until-changed';
import { waitForReplicas } from './testing/wait-for-replicas';
import type { ConfirmEvent } from './types/confirm-event.type';
import type { RouteDecision } from './types/route-decision.type';
import type { RouterObserver } from './types/router-observer.type';

/**
 * A node changes under the router: the probe connection is torn (a replica
 * restart), the replica WAL receiver is stopped (the primary is unreachable for it), behind the address is
 * another server or a balancer over several.
 */
jest.setTimeout(60_000);

const env = replicationEnv();
const APP = {
  primary: asRole(env.primary, 'app'),
  r1: asRole(env.replica1, 'app'),
  r2: asRole(env.replica2, 'app'),
};

let table: string;
let now = 0;
let nextId = 0;
const routers: ReplicaRouter<string>[] = [];
const pools: Pool[] = [];
const proxies: SwitchingProxy[] = [];
const restores: (() => Promise<void>)[] = [];
const applicationNames: string[] = [];

const pool = (url: string): Pool => {
  const created = new Pool({ connectionString: url, max: 2 });
  created.on('error', () => undefined);
  pools.push(created);
  return created;
};

/** An own `application_name` of the probe connections: they can be found and terminated on the server. */
const probeName = (): string => {
  const name = `spec-node-${randomUUID().slice(0, 8)}`;
  applicationNames.push(name);
  return name;
};

const makeRouter = (
  replicas: readonly { name: string; connection: string; balanced?: boolean }[],
  applicationName: string,
  observer: RouterObserver = {},
): ReplicaRouter<string> => {
  const router = new ReplicaRouter<string>({
    primary: { name: 'primary', connection: APP.primary, target: 'primary' },
    replicas: replicas.map((replica) => ({
      name: replica.name,
      connection: { connectionString: replica.connection, application_name: applicationName },
      target: replica.name,
      ...(replica.balanced === undefined ? {} : { balanced: replica.balanced }),
    })),
    secrets: [SPEC_SECRET],
    clock: () => now,
    stateTtlMs: 1_000,
    probeTimeoutMs: 1_000,
    observer,
  });
  routers.push(router);
  return router;
};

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

/** The decision as soon as it stopped being "this replica": a connection loss reaches the client asynchronously. */
const untilNotReplica = (
  router: ReplicaRouter<string>,
  token: string,
  node: string,
): Promise<RouteDecision<string>> =>
  untilChanged(
    () => router.route(token),
    (decision) => decision.node === node,
  );

beforeAll(async () => {
  table = await createSharedTable(env.primary, [env.replica1, env.replica2]);
});

afterEach(async () => {
  for (const restore of restores.splice(0)) {
    await restore();
  }
  for (const url of [env.replica1, env.replica2]) {
    await adminQuery(url, 'SELECT pg_wal_replay_resume()');
    await setApplyDelay(url, null);
  }
  await waitForReplicas(env.primary, [env.replica1, env.replica2]);
  await Promise.all(routers.splice(0).map((router) => router.close()));
  for (const proxy of proxies.splice(0)) {
    await proxy.close();
  }
  await Promise.all(pools.splice(0).map((created) => created.end()));
  for (const name of applicationNames.splice(0)) {
    for (const url of [env.primary, env.replica1, env.replica2]) {
      await terminateBackends(url, name);
    }
  }
});

describe('the replica probe connection is torn (a restart, the network)', () => {
  it('a state taken through a torn connection is no longer used: the decision is by a fresh probe', async () => {
    const name = probeName();
    const router = makeRouter([{ name: 'r1', connection: APP.r1 }], name);
    const { token } = await writeAndToken(router);
    await waitForReplicas(env.primary, [env.replica1]);
    expect((await router.route(token)).node).toBe('r1');

    // A fresh probe will show the pause; the cache (the clock stands still — it will not expire by itself) remembers "caught up".
    await adminQuery(env.replica1, 'SELECT pg_wal_replay_pause()');
    expect(await terminateBackends(env.replica1, name)).toBe(1);

    const decision = await untilNotReplica(router, token, 'r1');
    expect(decision.role).toBe(NODE_ROLE.primary);
    expect(decision.excluded).toEqual([{ node: 'r1', reason: EXCLUSION_REASON.paused }]);
  });
});

describe('the replica WAL receiver is stopped (the primary is unreachable for it)', () => {
  it('the timeline of the same replica instance is known — a read with a token goes to the replica, not to the primary', async () => {
    const router = makeRouter([{ name: 'r1', connection: APP.r1 }], probeName());
    const { id, token } = await writeAndToken(router);
    await waitForReplicas(env.primary, [env.replica1]);
    expect((await router.route(token)).node).toBe('r1');
    restores.push(await stopWalReceiver(env.replica1));
    now += 10_000;

    const decision = await router.route(token);
    expect(decision.role).toBe(NODE_ROLE.replica);
    expect(decision.node).toBe('r1');
    expect(decision.reason).toBe(ROUTE_REASON.replicaCaughtUp);
    const [seen] = await adminQuery<{ found: boolean }>(
      env.replica1,
      `SELECT EXISTS (SELECT 1 FROM ${table} WHERE id = ${id}) AS found`,
    );
    expect(seen?.found).toBe(true);

    // Control: a router that did not see the timeline of this replica does not guess it.
    const fresh = makeRouter([{ name: 'r1', connection: APP.r1 }], probeName());
    const unknown = await fresh.route(token);
    expect(unknown.role).toBe(NODE_ROLE.primary);
    expect(unknown.excluded).toEqual([{ node: 'r1', reason: EXCLUSION_REASON.timelineUnknown }]);
  });

  it('the same address is already ANOTHER server: the timeline of the previous instance does not carry over', async () => {
    const proxy = await SwitchingProxy.start([env.replica1, env.replica2]);
    proxies.push(proxy);
    proxy.target(0);
    const name = probeName();
    const router = makeRouter([{ name: 'x', connection: proxy.urlFor(APP.r1) }], name);
    const { token } = await writeAndToken(router);
    await waitForReplicas(env.primary, [env.replica1, env.replica2]);
    expect((await router.route(token)).node).toBe('x');

    restores.push(await stopWalReceiver(env.replica2));
    proxy.target(1);
    expect(await terminateBackends(env.replica1, name)).toBe(1);

    const decision = await untilNotReplica(router, token, 'x');
    expect(decision.role).toBe(NODE_ROLE.primary);
    expect(decision.excluded).toEqual([{ node: 'x', reason: EXCLUSION_REASON.timelineUnknown }]);
  });
});

describe('the replica address is a balancer over several', () => {
  it('the decision is confirmed on the read connection: each read sees the write, the lagging server is rejected', async () => {
    const proxy = await SwitchingProxy.start([env.replica1, env.replica2]);
    proxies.push(proxy);
    await setApplyDelay(env.replica2, '1h');
    const confirmEvents: ConfirmEvent[] = [];
    const router = makeRouter(
      [{ name: 'ro', connection: proxy.urlFor(APP.r1), balanced: true }],
      probeName(),
      { confirmed: (event) => confirmEvents.push(event) },
    );
    const { id, token } = await writeAndToken(router);
    await waitForReplicas(env.primary, [env.replica1]);
    const primaryPool = pool(APP.primary);

    const reads: { readonly confirmed: boolean; readonly seen: boolean }[] = [];
    for (let i = 0; i < 10; i += 1) {
      const decision = await router.route(token);
      expect(decision.role).toBe(NODE_ROLE.replica);
      expect(decision.mustConfirm).toBe(true);
      const client = new Client({ connectionString: proxy.urlFor(APP.r1) });
      client.on('error', () => undefined);
      await client.connect();
      try {
        const confirmed = await router.confirm(decision, client);
        const reader = confirmed ? client : primaryPool;
        const seen = ((await reader.query(`SELECT 1 FROM ${table} WHERE id = $1`, [id])).rowCount ?? 0) === 1;
        reads.push({ confirmed, seen });
      } finally {
        await client.end();
      }
    }
    expect(reads.map((read) => read.seen)).toEqual(Array.from({ length: 10 }, () => true));
    // A round-robin balancer: some read connections got to the lagging server and were rejected.
    expect(reads.filter((read) => read.confirmed).length).toBeGreaterThanOrEqual(3);
    expect(reads.filter((read) => !read.confirmed).length).toBeGreaterThanOrEqual(3);
    // confirm refusals are visible in the counters and in the hook, with a reason: the "replica" decision is already counted in reads.
    const confirms = router.stats().confirms;
    expect(confirms.confirmed).toBe(reads.filter((read) => read.confirmed).length);
    expect(confirms.rejected).toBe(reads.filter((read) => !read.confirmed).length);
    expect(confirms.reasons).toEqual({ behind: confirms.rejected });
    expect(confirmEvents.map((event) => event.confirmed)).toEqual(reads.map((read) => read.confirmed));
  });

  it('the confirmation query was refused or did not answer — "no" (a read from the primary), with the reason unavailable and an error in the hook', async () => {
    const events: ConfirmEvent[] = [];
    const router = makeRouter([{ name: 'r1', connection: APP.r1 }], probeName(), {
      confirmed: (event) => events.push(event),
    });
    const { token } = await writeAndToken(router);
    await waitForReplicas(env.primary, [env.replica1]);
    const decision = await router.route(token);
    expect(decision.role).toBe(NODE_ROLE.replica);
    const failing = { query: () => Promise.reject(new Error('the read connection is torn')) };
    const silent = { query: () => new Promise<never>(() => undefined) };
    expect(await router.confirm(decision, failing)).toBe(false);
    expect(await router.confirm(decision, silent)).toBe(false);
    expect(await router.confirm(decision, pool(APP.r1))).toBe(true);
    expect(router.stats().confirms).toEqual({ confirmed: 1, rejected: 2, reasons: { unavailable: 2 } });
    expect(events.map((event) => [event.confirmed, event.reason, event.error?.message])).toEqual([
      [false, EXCLUSION_REASON.unavailable, 'the read connection is torn'],
      [false, EXCLUSION_REASON.unavailable, 'the node state was not determined within 1000 ms'],
      [true, null, undefined],
    ]);
  });

  it('the server instance does not depend on the DateStyle and TimeZone of the session: the probe and the read connection see one instance', async () => {
    const instances: (string | null)[] = [];
    for (const settings of [
      "SET TimeZone = 'UTC'; SET DateStyle = 'ISO, MDY'",
      "SET TimeZone = 'Asia/Tokyo'; SET DateStyle = 'SQL, DMY'",
    ]) {
      const client = new Client({ connectionString: APP.r1 });
      client.on('error', () => undefined);
      await client.connect();
      try {
        await client.query(settings);
        instances.push(readNodeState((await client.query(PROBE_SQL.STATE)).rows[0]).instance);
      } finally {
        await client.end();
      }
    }
    expect(instances[0]).not.toBeNull();
    expect(instances[1]).toBe(instances[0]);
  });

  it('a "primary" decision needs no confirmation; a foreign decision is a refusal', async () => {
    const router = makeRouter([{ name: 'r1', connection: APP.r1 }], probeName());
    const other = makeRouter([{ name: 'r1', connection: APP.r1 }], probeName());
    const replicaPool = pool(APP.r1);
    await adminQuery(env.replica1, 'SELECT pg_wal_replay_pause()');
    const { token } = await writeAndToken(router);
    const toPrimary = await router.route(token);
    expect(toPrimary.role).toBe(NODE_ROLE.primary);
    expect(toPrimary.mustConfirm).toBe(false);
    expect(await router.confirm(toPrimary, replicaPool)).toBe(true);

    await adminQuery(env.replica1, 'SELECT pg_wal_replay_resume()');
    await waitForReplicas(env.primary, [env.replica1]);
    now += 10_000;
    const toReplica = await other.route(token);
    expect(toReplica.role).toBe(NODE_ROLE.replica);
    expect(toReplica.mustConfirm).toBe(false);
    await expect(router.confirm(toReplica, replicaPool)).rejects.toThrow('not issued by this router');
    expect(await other.confirm(toReplica, replicaPool)).toBe(true);
  });
});
