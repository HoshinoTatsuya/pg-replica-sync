import { Pool } from 'pg';

import { EXCLUSION_REASON } from './constants/exclusion-reason.constant';
import { NODE_ROLE } from './constants/node-role.constant';
import { ROUTE_REASON } from './constants/route-reason.constant';
import { ReplicaRouter } from './replica-router';
import { adminQuery } from './testing/admin-query';
import { asRole } from './testing/as-role';
import { createSharedTable } from './testing/create-shared-table';
import { replayLsn } from './testing/replay-lsn';
import { replicationEnv } from './testing/replication-env';
import { SPEC_SECRET } from './testing/spec-secret';
import { waitForReplicas } from './testing/wait-for-replicas';
import { TokenCodec } from './token-codec';

/**
 * A promotion on a real replication: the third (expendable) replica becomes
 * the primary of a new timeline (`pg_promote`), the first one keeps following the
 * original primary. The specs go in order: the second relies on the promotion from the first.
 *
 * A repeated run on THE SAME topology (an own topology, a mutation run):
 * the third replica is already the primary of timeline 2, and SQL cannot turn it back into a replica. Then
 * the first spec, instead of "before the promotion r3 fits", asserts this known
 * state (not in recovery, timeline 2), and the further assertions are the same: the run is
 * green on correct code and on a repeat, not red on any code.
 */
jest.setTimeout(90_000);

const SECRET = SPEC_SECRET;
const env = replicationEnv();
const APP = {
  primary: asRole(env.primary, 'app'),
  r1: asRole(env.replica1, 'app'),
  r3: asRole(env.replica3, 'app'),
};

let table: string;
let now = 0;
/** The third replica is still a replica (the first run on the topology), not a primary from a previous run. */
let replica3Fresh = false;
const routers: ReplicaRouter<string>[] = [];
const pools: Pool[] = [];

/** A pool of the node under the application role: a token after a COMMIT that has already returned. */
const executor = (url: string): Pool => {
  const created = new Pool({ connectionString: url, max: 1 });
  created.on('error', () => undefined);
  pools.push(created);
  return created;
};

const makeRouter = (
  primary: { name: string; connection: string },
  replicas: readonly { name: string; connection: string }[],
): ReplicaRouter<string> => {
  const router = new ReplicaRouter<string>({
    primary: { ...primary, target: primary.name },
    replicas: replicas.map((replica) => ({ ...replica, target: replica.name })),
    secrets: [SECRET],
    clock: () => now,
  });
  routers.push(router);
  return router;
};

const positionOf = (token: string) => {
  const decoded = new TokenCodec([SECRET]).decode(token);
  if (decoded.kind !== 'position') {
    throw new Error(`a token without a position: ${decoded.kind}`);
  }
  return decoded.position;
};

beforeAll(async () => {
  const [state] = await adminQuery<{ recovery: boolean }>(
    env.replica3,
    'SELECT pg_is_in_recovery() AS recovery',
  );
  replica3Fresh = state?.recovery === true;
  table = await createSharedTable(env.primary, replica3Fresh ? [env.replica1, env.replica3] : [env.replica1]);
});

afterAll(async () => {
  await Promise.all(routers.splice(0).map((router) => router.close()));
  await Promise.all(pools.splice(0).map((created) => created.end()));
});

describe('failover: a replica became the primary', () => {
  it('pg_promote — the node stops counting as a replica (promoted) both with a token and without', async () => {
    const router = makeRouter({ name: 'primary', connection: APP.primary }, [
      { name: 'r1', connection: APP.r1 },
      { name: 'r3', connection: APP.r3 },
    ]);
    await adminQuery(env.primary, `INSERT INTO ${table} (id) VALUES (1)`);
    const token = await router.issueToken(executor(APP.primary));
    if (replica3Fresh) {
      await waitForReplicas(env.primary, [env.replica1, env.replica3]);
      const before = [await router.route(token), await router.route(token)];
      expect(before.map((decision) => decision.node).sort()).toEqual(['r1', 'r3']);
      const [promoted] = await adminQuery<{ ok: boolean }>(env.replica3, 'SELECT pg_promote(true, 60) AS ok');
      expect(promoted?.ok).toBe(true);
    } else {
      // A repeated run: r3 was promoted by the previous one — this state is asserted.
      const [state] = await adminQuery<{ recovery: boolean; tli: string }>(
        env.replica3,
        'SELECT pg_is_in_recovery() AS recovery, substr(pg_walfile_name(pg_current_wal_insert_lsn()), 1, 8) AS tli',
      );
      expect(state).toEqual({ recovery: false, tli: '00000002' });
      await waitForReplicas(env.primary, [env.replica1]);
    }
    now += 10_000;

    for (const decision of [await router.route(token), await router.route(token), await router.route()]) {
      expect(decision.node).toBe('r1');
      expect(decision.excluded).toEqual([{ node: 'r3', reason: EXCLUSION_REASON.promoted }]);
    }
  });

  it('a token of the new timeline: a replica of the old timeline with a GREATER position has not "caught up", the primary', async () => {
    // The new primary (r3, timeline 2) — a write and a token.
    const promotedRouter = makeRouter({ name: 'r3', connection: APP.r3 }, [
      { name: 'r1', connection: APP.r1 },
    ]);
    // An own table on the new primary: on a repeated run the spec table is created after
    // the promotion and does not reach r3.
    const tl2Table = await createSharedTable(env.replica3, []);
    await adminQuery(env.replica3, `INSERT INTO ${tl2Table} (id) VALUES (2)`);
    const tokenTl2 = await promotedRouter.issueToken(executor(APP.r3));
    const position = positionOf(tokenTl2);
    expect(position.timeline).toBe(2);

    // The old timeline goes further by number: r1 replays a position GREATER than the token position.
    // A segment switch moves the position of the old timeline to the boundary of the next 16 MB.
    await adminQuery(env.primary, `INSERT INTO ${table} (id) VALUES (1000)`);
    for (let i = 0; i < 4 && (await replayLsn(env.replica1)) <= position.lsn; i += 1) {
      await adminQuery(env.primary, 'SELECT pg_switch_wal()');
      await adminQuery(env.primary, "SELECT pg_logical_emit_message(true, 'spec', 'after-switch')");
      await waitForReplicas(env.primary, [env.replica1]);
    }
    expect((await replayLsn(env.replica1)) > position.lsn).toBe(true);

    // The router of the old primary: a token from timeline 2 — the primary, r1 is another timeline.
    const oldRouter = makeRouter({ name: 'primary', connection: APP.primary }, [
      { name: 'r1', connection: APP.r1 },
    ]);
    const decision = await oldRouter.route(tokenTl2);
    expect(decision.role).toBe(NODE_ROLE.primary);
    expect(decision.reason).toBe(ROUTE_REASON.tokenOtherTimeline);
    expect(decision.excluded).toEqual([{ node: 'r1', reason: EXCLUSION_REASON.timelineMismatch }]);

    // The router of the new primary: r1 (timeline 1) does not fit for a read without a token either.
    const noToken = await promotedRouter.route();
    expect(noToken.role).toBe(NODE_ROLE.primary);
    expect(noToken.excluded).toEqual([{ node: 'r1', reason: EXCLUSION_REASON.timelineMismatch }]);
    // A token of the old timeline: r1 follows the old primary and sees the write of this timeline —
    // reading it from r1 is correct, even if the router is configured for the new primary.
    const oldToken = await oldRouter.issueToken(executor(APP.primary));
    await waitForReplicas(env.primary, [env.replica1]);
    const legacy = await promotedRouter.route(oldToken);
    expect(legacy.node).toBe('r1');
    expect(legacy.reason).toBe(ROUTE_REASON.replicaCaughtUp);
  });
});
