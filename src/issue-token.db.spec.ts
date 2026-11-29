import { Pool } from 'pg';

import { NODE_ROLE } from './constants/node-role.constant';
import { parseLsn } from './parse-lsn';
import { ReplicaRouter } from './replica-router';
import { adminQuery } from './testing/admin-query';
import { asRole } from './testing/as-role';
import { createSharedTable } from './testing/create-shared-table';
import { replicationEnv } from './testing/replication-env';
import { SPEC_SECRET } from './testing/spec-secret';
import { waitForReplay } from './testing/wait-for-replay';
import { waitForReplicas } from './testing/wait-for-replicas';
import { TokenCodec } from './token-codec';
import { tokenLsn } from './token-lsn';
import { TransactionNotCommittedError } from './transaction-not-committed.error';
import { TransactionNotOpenError } from './transaction-not-open.error';

/**
 * The token position on a real primary: not smaller than the end of COMMIT, also with
 * `synchronous_commit = off`; COMMIT and the token in one call; a token on an
 * idle primary right after a segment switch is passed by the replica without
 * waiting for someone else's WAL record.
 */
jest.setTimeout(60_000);

const env = replicationEnv();
const APP = { primary: asRole(env.primary, 'app'), r1: asRole(env.replica1, 'app') };
const LAYOUT = { maxAlign: 8, blockSize: 8192, segmentSize: 16 * 1024 * 1024 };

let table: string;
const routers: ReplicaRouter<string>[] = [];
const pools: Pool[] = [];

const makeRouter = (): ReplicaRouter<string> => {
  const router = new ReplicaRouter<string>({
    primary: { name: 'primary', connection: APP.primary, target: 'primary' },
    replicas: [{ name: 'r1', connection: APP.r1, target: 'r1' }],
    secrets: [SPEC_SECRET],
  });
  routers.push(router);
  return router;
};

const pool = (): Pool => {
  const created = new Pool({ connectionString: APP.primary, max: 1 });
  created.on('error', () => undefined);
  pools.push(created);
  return created;
};

const lsnOf = (token: string): bigint => {
  const decoded = new TokenCodec([SPEC_SECRET]).decode(token);
  if (decoded.kind !== 'position') {
    throw new Error(`a token without a position: ${decoded.kind}`);
  }
  return decoded.position.lsn;
};

beforeAll(async () => {
  table = await createSharedTable(env.primary, [env.replica1]);
});

afterEach(async () => {
  await Promise.all(routers.splice(0).map((router) => router.close()));
  await Promise.all(pools.splice(0).map((created) => created.end()));
});

describe('the token position', () => {
  it('synchronous_commit = off: each token is not smaller than the insert position right after COMMIT (and therefore the end of COMMIT)', async () => {
    const router = makeRouter();
    const client = await pool().connect();
    const below: string[] = [];
    try {
      await client.query('SET synchronous_commit = off');
      for (let i = 0; i < 50; i += 1) {
        await client.query('BEGIN');
        await client.query(`INSERT INTO ${table} (id) VALUES ($1)`, [10_000 + i]);
        await client.query('COMMIT');
        const after = (await client.query<{ lsn: string }>('SELECT pg_current_wal_insert_lsn()::text AS lsn'))
          .rows[0];
        const floor = tokenLsn(parseLsn(after?.lsn ?? ''), LAYOUT);
        const token = lsnOf(await router.issueToken(client));
        if (token < floor) {
          below.push(`${i}: token ${token} < ${floor}`);
        }
      }
    } finally {
      client.release();
    }
    expect(below).toEqual([]);
  });

  it('COMMIT and the token in one call: the write is visible on the replica chosen by the token', async () => {
    const router = makeRouter();
    const client = await pool().connect();
    let token: string;
    try {
      await client.query('BEGIN');
      await client.query(`INSERT INTO ${table} (id) VALUES (1)`);
      token = await router.commitAndIssueToken(client);
    } finally {
      client.release();
    }
    await waitForReplicas(env.primary, [env.replica1]);
    const decision = await router.route(token);
    expect(decision.role).toBe(NODE_ROLE.replica);
    const [row] = await adminQuery<{ found: boolean }>(
      env.replica1,
      `SELECT EXISTS (SELECT 1 FROM ${table} WHERE id = 1) AS found`,
    );
    expect(row?.found).toBe(true);
  });

  it('a closed router (shutdown): the README pattern — COMMIT went through, a "primary only" token, the next one from the pool without someone else\'s transaction', async () => {
    const router = makeRouter();
    await router.close();
    const shared = pool();
    const client = await shared.connect();
    let token = '';
    try {
      await client.query('BEGIN');
      await client.query(`INSERT INTO ${table} (id) VALUES (20)`);
      token = await router.commitAndIssueToken(client);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    expect(new TokenCodec([SPEC_SECRET]).decode(token).kind).toBe('unresolved');
    const next = await shared.connect();
    try {
      const [state] = (
        await next.query<{ open: boolean }>('SELECT pg_current_xact_id_if_assigned() IS NOT NULL AS open')
      ).rows;
      expect(state?.open).toBe(false);
      // The write is committed BY THE CALL ITSELF, not by someone else's COMMIT of the next one from the pool.
      expect((await next.query(`SELECT 1 FROM ${table} WHERE id = 20`)).rowCount).toBe(1);
    } finally {
      next.release();
    }
  });

  it('a wrapper of the access layer moves the driver refusal into cause: a transaction in error is recognised and finished — the pool is not poisoned', async () => {
    const router = makeRouter();
    const shared = pool();
    const client = await shared.connect();
    const wrapped = {
      query: async (text: string) => {
        try {
          return await client.query(text);
        } catch (error) {
          throw new Error(`access layer: ${(error as Error).message}`, { cause: error });
        }
      },
    };
    try {
      await client.query('BEGIN');
      await client.query(`INSERT INTO ${table} (id) VALUES (21)`);
      await expect(client.query('SELECT 1 / 0')).rejects.toThrow('division by zero');
      await expect(router.commitAndIssueToken(wrapped)).rejects.toThrow(TransactionNotCommittedError);
    } finally {
      client.release();
    }
    const next = await shared.connect();
    try {
      expect((await next.query('SELECT 1 AS ok')).rows).toEqual([{ ok: 1 }]);
      expect((await next.query(`SELECT 1 FROM ${table} WHERE id = 21`)).rowCount).toBe(0);
    } finally {
      next.release();
    }
  });

  it('a transaction in error: it is finished with ROLLBACK — a refusal, there is no write, the connection is usable again', async () => {
    const router = makeRouter();
    const client = await pool().connect();
    try {
      await client.query('BEGIN');
      await client.query(`INSERT INTO ${table} (id) VALUES (2)`);
      await expect(client.query('SELECT 1 / 0')).rejects.toThrow('division by zero');
      await expect(router.commitAndIssueToken(client)).rejects.toThrow(TransactionNotCommittedError);
      expect((await client.query(`SELECT 1 FROM ${table} WHERE id = 2`)).rowCount).toBe(0);
    } finally {
      client.release();
    }
  });

  it('a pool, a wrapper over a pool and a connection without BEGIN: there is no transaction on this connection — a refusal, COMMIT is not sent, the write transaction is intact', async () => {
    const router = makeRouter();
    const shared = pool();
    const writer = await pool().connect();
    try {
      await writer.query('BEGIN');
      await writer.query(`INSERT INTO ${table} (id) VALUES (4)`);
      const wrapper = { query: (text: string) => shared.query(text) };
      await expect(router.commitAndIssueToken(wrapper)).rejects.toThrow(TransactionNotOpenError);
      // The type rejects a pool (NotAPool); at runtime it is the same refusal if the type is bypassed.
      await expect(router.commitAndIssueToken(shared as never)).rejects.toThrow(TransactionNotOpenError);
      // The write transaction is still open, and the write is not visible from outside.
      expect(
        (await writer.query<{ open: boolean }>('SELECT pg_current_xact_id_if_assigned() IS NOT NULL AS open'))
          .rows[0]?.open,
      ).toBe(true);
      expect((await shared.query(`SELECT 1 FROM ${table} WHERE id = 4`)).rowCount).toBe(0);
      // A real transaction client — a token, and the write is visible.
      const token = await router.commitAndIssueToken(writer);
      expect(new TokenCodec([SPEC_SECRET]).decode(token).kind).toBe('position');
      expect((await shared.query(`SELECT 1 FROM ${table} WHERE id = 4`)).rowCount).toBe(1);
      // A write without BEGIN — there is no transaction block: a refusal (for it — issueToken).
      await writer.query(`INSERT INTO ${table} (id) VALUES (5)`);
      await expect(router.commitAndIssueToken(writer)).rejects.toThrow(TransactionNotOpenError);
    } finally {
      writer.release();
    }
  });

  it('legitimate twins: a transaction without a write and a transaction with its own savepoint — a token with a position', async () => {
    const router = makeRouter();
    const client = await pool().connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT count(*) FROM ${table}`);
      expect(new TokenCodec([SPEC_SECRET]).decode(await router.commitAndIssueToken(client)).kind).toBe(
        'position',
      );
      await client.query('BEGIN');
      await client.query('SAVEPOINT pg_replica_sync_commit');
      await client.query(`INSERT INTO ${table} (id) VALUES (6)`);
      await client.query('SAVEPOINT mine');
      await client.query(`INSERT INTO ${table} (id) VALUES (7)`);
      expect(new TokenCodec([SPEC_SECRET]).decode(await router.commitAndIssueToken(client)).kind).toBe(
        'position',
      );
      expect((await client.query(`SELECT id FROM ${table} WHERE id IN (6, 7) ORDER BY id`)).rows).toEqual([
        { id: 6 },
        { id: 7 },
      ]);
    } finally {
      client.release();
    }
  });

  it('an idle primary right after a segment switch: the replica passes a token without a new write within 3 s', async () => {
    const router = makeRouter();
    await adminQuery(env.primary, `INSERT INTO ${table} (id) VALUES (3)`);
    await adminQuery(env.primary, 'SELECT pg_switch_wal()');
    const token = lsnOf(await router.issueToken(pool()));
    // Without reducing to the page boundary the token would stand behind the segment header (+40 bytes),
    // where there is no record, and the replica would pass it only with the next WAL record
    // (a background snapshot of transactions — once per 15 s, and only if the primary was not idle).
    await waitForReplay(env.replica1, token, 3_000);
  });
});
