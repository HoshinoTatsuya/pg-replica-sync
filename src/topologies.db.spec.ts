import { Pool } from 'pg';

import { EXCLUSION_REASON } from './constants/exclusion-reason.constant';
import { NODE_ROLE } from './constants/node-role.constant';
import { ROUTE_REASON } from './constants/route-reason.constant';
import { ReplicaRouter } from './replica-router';
import { adminQuery } from './testing/admin-query';
import { asRole } from './testing/as-role';
import { createSharedTable } from './testing/create-shared-table';
import { replicationEnv } from './testing/replication-env';
import { SPEC_SECRET } from './testing/spec-secret';
import { waitForReplay } from './testing/wait-for-replay';
import { waitForReplicas } from './testing/wait-for-replicas';
import { TokenCodec } from './token-codec';

/**
 * Topologies other than "a replica of the primary": a cascading replica (a replica of a replica) and
 * a replica only through the WAL archive. A cascading one sees the timeline with its own
 * WAL receiver and fits; an archive one has no receiver — the timeline is not
 * proven, and it is excluded even having replayed the token position.
 */
jest.setTimeout(60_000);

const env = replicationEnv();
const APP = {
  primary: asRole(env.primary, 'app'),
  cascade: asRole(env.cascade, 'app'),
  archive: asRole(env.archive, 'app'),
};

let table: string;
const routers: ReplicaRouter<string>[] = [];
const pools: Pool[] = [];

const makeRouter = (replicas: readonly { name: string; connection: string }[]): ReplicaRouter<string> => {
  const router = new ReplicaRouter<string>({
    primary: { name: 'primary', connection: APP.primary, target: 'primary' },
    replicas: replicas.map((replica) => ({ ...replica, target: replica.name })),
    secrets: [SPEC_SECRET],
  });
  routers.push(router);
  return router;
};

const writeAndToken = async (router: ReplicaRouter<string>, id: number): Promise<string> => {
  const primary = new Pool({ connectionString: APP.primary, max: 1 });
  primary.on('error', () => undefined);
  pools.push(primary);
  const client = await primary.connect();
  try {
    await client.query('BEGIN');
    await client.query(`INSERT INTO ${table} (id) VALUES ($1)`, [id]);
    return await router.commitAndIssueToken(client);
  } finally {
    client.release();
  }
};

const lsnOf = (token: string): bigint => {
  const decoded = new TokenCodec([SPEC_SECRET]).decode(token);
  if (decoded.kind !== 'position') {
    throw new Error(`a token without a position: ${decoded.kind}`);
  }
  return decoded.position.lsn;
};

beforeAll(async () => {
  table = await createSharedTable(env.primary, [env.replica1, env.cascade]);
});

afterEach(async () => {
  await Promise.all(routers.splice(0).map((router) => router.close()));
  await Promise.all(pools.splice(0).map((created) => created.end()));
});

describe('a cascading replica and a replica through the WAL archive', () => {
  it('the cascading replica replayed the token — the read goes to it, and the write is visible there', async () => {
    const router = makeRouter([{ name: 'cascade', connection: APP.cascade }]);
    const token = await writeAndToken(router, 1);
    await waitForReplicas(env.primary, [env.replica1, env.cascade]);

    const decision = await router.route(token);
    expect(decision).toMatchObject({
      role: NODE_ROLE.replica,
      node: 'cascade',
      reason: ROUTE_REASON.replicaCaughtUp,
    });
    const [row] = await adminQuery<{ found: boolean }>(
      env.cascade,
      `SELECT EXISTS (SELECT 1 FROM ${table} WHERE id = 1) AS found`,
    );
    expect(row?.found).toBe(true);
    expect((await router.route()).node).toBe('cascade');
  });

  it('a replica only through the archive replayed the token position — still excluded: the timeline is not proven without a WAL receiver', async () => {
    const router = makeRouter([{ name: 'archive', connection: APP.archive }]);
    const token = await writeAndToken(router, 2);
    // The segment with the write goes to the archive only after a switch.
    await adminQuery(env.primary, 'SELECT pg_switch_wal()');
    await waitForReplay(env.archive, lsnOf(token), 30_000);

    for (const decision of [await router.route(token), await router.route()]) {
      expect(decision.role).toBe(NODE_ROLE.primary);
      expect(decision.excluded).toEqual([{ node: 'archive', reason: EXCLUSION_REASON.timelineUnknown }]);
    }
  });
});
