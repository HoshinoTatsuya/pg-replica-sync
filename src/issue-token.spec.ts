import { REPLICA_SYNC_DEFAULTS } from './constants/replica-sync-defaults.constant';
import { ROUTE_REASON } from './constants/route-reason.constant';
import { InvalidReplicaSyncOptionsError } from './invalid-replica-sync-options.error';
import { parseLsn } from './parse-lsn';
import { ReplicaRouter } from './replica-router';
import { SPEC_SECRET } from './testing/spec-secret';
import { TokenCodec } from './token-codec';
import { TransactionNotCommittedError } from './transaction-not-committed.error';
import { TransactionNotOpenError } from './transaction-not-open.error';
import type { RouteReason } from './types/route-reason.type';
import type { SqlCommandExecutor } from './types/sql-command-executor.type';
import type { SqlQueryExecutor } from './types/sql-query-executor.type';

/**
 * Token issue without a database: the caller sets the connection (a fake), the node
 * addresses are not used — the router does not open a single connection.
 */
jest.setTimeout(10_000);

const AT = 1_700_000_000_000;
const UNUSED = 'postgres://app:app@127.0.0.1:1/postgres';
const routers: ReplicaRouter<string>[] = [];

const makeRouter = (options: { probeTimeoutMs?: number } = {}): ReplicaRouter<string> => {
  const router = new ReplicaRouter<string>({
    primary: { name: 'primary', connection: UNUSED, target: 'primary' },
    replicas: [{ name: 'r1', connection: UNUSED, target: 'r1' }],
    secrets: [SPEC_SECRET],
    wallClock: () => AT,
    ...options,
  });
  routers.push(router);
  return router;
};

/** A primary probe row after COMMIT. */
const primaryRow = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  in_recovery: false,
  system_id: '7708384681250484264',
  started_at: '2026-11-16 10:00:00+00',
  insert_lsn: '0/5002100',
  wal_file: '000000010000000000000005',
  write_pending: false,
  has_stats: true,
  wal_layout: [8, 8192, 16_777_216],
  ...patch,
});

const executorOf = (row: Record<string, unknown>, calls: string[] = []): SqlQueryExecutor => ({
  query: async (text: string) => {
    calls.push(text);
    return { rows: [row] };
  },
});

const decode = (token: string) => new TokenCodec([SPEC_SECRET]).decode(token);

afterEach(async () => {
  await Promise.all(routers.splice(0).map((router) => router.close()));
});

describe('the token after a write', () => {
  it('without an executor — a refusal: the probe connection does not see the transaction of another connection', async () => {
    const router = makeRouter();
    const call = router.issueToken as unknown as (executor?: unknown) => Promise<string>;
    await expect(call.call(router)).rejects.toThrow(TypeError);
    await expect(call.call(router, null)).rejects.toThrow(TypeError);
    await expect(call.call(router, {})).rejects.toThrow(TypeError);
  });

  it('the position, the timeline, the cluster and the issue moment come from the row of the write connection', async () => {
    const token = await makeRouter().issueToken(executorOf(primaryRow()));
    expect(decode(token)).toEqual({
      kind: 'position',
      position: { systemId: '7708384681250484264', timeline: 1, lsn: parseLsn('0/5002100') },
      issuedAt: AT,
    });
  });

  it('an insert position right after a page header — the token at the page boundary', async () => {
    const token = await makeRouter().issueToken(executorOf(primaryRow({ insert_lsn: '0/5002018' })));
    expect(decode(token)).toMatchObject({ kind: 'position', position: { lsn: parseLsn('0/5002000') } });
    const segment = await makeRouter().issueToken(executorOf(primaryRow({ insert_lsn: '0/6000028' })));
    expect(decode(segment)).toMatchObject({ kind: 'position', position: { lsn: parseLsn('0/6000000') } });
  });

  it('an uncommitted write on this connection, the node in recovery — a "primary only" token and the hook', async () => {
    const unresolved: string[] = [];
    const router = new ReplicaRouter<string>({
      primary: { name: 'primary', connection: UNUSED, target: 'primary' },
      replicas: [],
      secrets: [SPEC_SECRET],
      wallClock: () => AT,
      observer: { tokenUnresolved: ({ error }) => unresolved.push(error.message) },
    });
    routers.push(router);
    expect(decode(await router.issueToken(executorOf(primaryRow({ write_pending: true }))))).toEqual({
      kind: 'unresolved',
      issuedAt: AT,
    });
    expect(decode(await router.issueToken(executorOf(primaryRow({ in_recovery: true }))))).toEqual({
      kind: 'unresolved',
      issuedAt: AT,
    });
    expect(unresolved).toEqual([
      'a transaction with a write is not committed yet: the position of its commit is unknown',
      'the node primary is in recovery: it is not the primary',
    ]);
  });

  it('the write connection does not answer — a "primary only" token at the probe ceiling, not a hang', async () => {
    const router = makeRouter({ probeTimeoutMs: 100 });
    const silent: SqlQueryExecutor = { query: () => new Promise(() => undefined) };
    const token = await router.issueToken(silent);
    expect(decode(token)).toEqual({ kind: 'unresolved', issuedAt: AT });
  });
});

describe('COMMIT and the token in one call', () => {
  /** A fake connection: SAVEPOINT and COMMIT answer as Postgres in the given transaction state. */
  const fakeClient = (calls: string[], state: 'open' | 'none' | 'failed'): SqlCommandExecutor => ({
    query: async (text: string) => {
      calls.push(text);
      if (text.startsWith('SAVEPOINT')) {
        if (state === 'none') {
          throw Object.assign(new Error('SAVEPOINT can only be used in transaction blocks'), {
            code: '25P01',
          });
        }
        if (state === 'failed') {
          throw Object.assign(new Error('current transaction is aborted'), { code: '25P02' });
        }
        return { rows: [], command: 'SAVEPOINT' };
      }
      if (text === 'COMMIT') {
        return { rows: [], command: state === 'failed' ? 'ROLLBACK' : 'COMMIT' };
      }
      return { rows: [primaryRow()], command: 'SELECT' };
    },
  });

  it('a transaction is open on the connection: SAVEPOINT, COMMIT, then the position — on it and in this order', async () => {
    const calls: string[] = [];
    const token = await makeRouter().commitAndIssueToken(fakeClient(calls, 'open'));
    expect(calls.slice(0, 2)).toEqual(['SAVEPOINT pg_replica_sync_commit', 'COMMIT']);
    expect(calls.length).toBe(3);
    expect(decode(token)).toMatchObject({ kind: 'position', position: { lsn: parseLsn('0/5002100') } });
  });

  it('there is no transaction on the connection (a pool, a wrapper over a pool, a write without BEGIN) — a refusal, COMMIT is not sent', async () => {
    const calls: string[] = [];
    await expect(makeRouter().commitAndIssueToken(fakeClient(calls, 'none'))).rejects.toThrow(
      TransactionNotOpenError,
    );
    expect(calls).toEqual(['SAVEPOINT pg_replica_sync_commit']);
  });

  it('a transaction in error: it is finished with ROLLBACK — a refusal, there is no token, COMMIT is not sent', async () => {
    const calls: string[] = [];
    await expect(makeRouter().commitAndIssueToken(fakeClient(calls, 'failed'))).rejects.toThrow(
      TransactionNotCommittedError,
    );
    expect(calls).toEqual(['SAVEPOINT pg_replica_sync_commit', 'ROLLBACK']);
  });

  /** A wrapper of the access layer: its own text, the driver refusal in `cause` (the wrapper's own code is not a SQLSTATE). */
  const wrapped = (client: SqlCommandExecutor, depth: number): SqlCommandExecutor => ({
    query: async (text: string) => {
      try {
        return await client.query(text);
      } catch (error) {
        let outer: unknown = error;
        for (let i = 0; i < depth; i += 1) {
          outer = Object.assign(new Error(`wrapper ${i}`, { cause: outer }), { code: 'ERR_WRAPPED' });
        }
        throw outer;
      }
    },
  });

  it.each([1, 3])(
    'SQLSTATE in the cause chain (wrappers: %i): no transaction — TransactionNotOpenError, a transaction in error — ROLLBACK',
    async (depth) => {
      const none: string[] = [];
      await expect(
        makeRouter().commitAndIssueToken(wrapped(fakeClient(none, 'none'), depth)),
      ).rejects.toThrow(TransactionNotOpenError);
      expect(none).toEqual(['SAVEPOINT pg_replica_sync_commit']);
      const failed: string[] = [];
      await expect(
        makeRouter().commitAndIssueToken(wrapped(fakeClient(failed, 'failed'), depth)),
      ).rejects.toThrow(TransactionNotCommittedError);
      expect(failed).toEqual(['SAVEPOINT pg_replica_sync_commit', 'ROLLBACK']);
    },
  );

  it('a cause chain with a cycle and a throwing getter — "there is no code": the exception goes out, without a hang', async () => {
    const looped = new Error('cycle') as Error & { cause?: unknown };
    looped.cause = looped;
    const getter = Object.defineProperty(new Error('getter'), 'code', {
      get(): never {
        throw new Error('the code getter failed');
      },
    });
    for (const failure of [looped, getter]) {
      const calls: string[] = [];
      const client: SqlCommandExecutor = {
        query: async (text: string) => {
          calls.push(text);
          throw failure;
        },
      };
      await expect(makeRouter().commitAndIssueToken(client)).rejects.toBe(failure);
      expect(calls).toEqual(['SAVEPOINT pg_replica_sync_commit']);
    }
  });

  it('a driver without the response tag (command): a healthy transaction after COMMIT gets a token, not "rolled back" (a retry would write a duplicate)', async () => {
    const calls: string[] = [];
    const client: SqlCommandExecutor = {
      query: async (text: string) => {
        calls.push(text);
        return text.startsWith('SELECT') ? { rows: [primaryRow()] } : { rows: [] };
      },
    };
    const token = await makeRouter().commitAndIssueToken(client);
    expect(calls.slice(0, 2)).toEqual(['SAVEPOINT pg_replica_sync_commit', 'COMMIT']);
    expect(decode(token)).toMatchObject({ kind: 'position', position: { lsn: parseLsn('0/5002100') } });
  });

  it('COMMIT answered with the ROLLBACK tag — a refusal, there is no token (the twin: the COMMIT tag — a token)', async () => {
    const reply = (tag: string): SqlCommandExecutor => ({
      query: async (text: string) =>
        text === 'COMMIT' ? { rows: [], command: tag } : { rows: [primaryRow()], command: 'SELECT' },
    });
    await expect(makeRouter().commitAndIssueToken(reply('ROLLBACK'))).rejects.toThrow(
      TransactionNotCommittedError,
    );
    expect(decode(await makeRouter().commitAndIssueToken(reply('COMMIT'))).kind).toBe('position');
  });

  it('another SAVEPOINT refusal — its exception goes out, COMMIT is not sent', async () => {
    const calls: string[] = [];
    const failure = Object.assign(new Error('connection lost'), { code: '08006' });
    const client: SqlCommandExecutor = {
      query: async (text: string) => {
        calls.push(text);
        throw failure;
      },
    };
    await expect(makeRouter().commitAndIssueToken(client)).rejects.toBe(failure);
    expect(calls).toEqual(['SAVEPOINT pg_replica_sync_commit']);
  });

  it('a COMMIT refusal — its exception goes out, there is no token', async () => {
    const failure = new Error('could not serialize access');
    const client: SqlCommandExecutor = {
      query: async (text: string) => {
        if (text === 'COMMIT') {
          throw failure;
        }
        return { rows: [], command: 'SAVEPOINT' };
      },
    };
    await expect(makeRouter().commitAndIssueToken(client)).rejects.toBe(failure);
  });
});

describe('a closed router: a write is not failed', () => {
  it('commitAndIssueToken after close(): COMMIT is sent (the transaction does not stay open), a "primary only" token, the hook', async () => {
    const unresolved: string[] = [];
    const router = new ReplicaRouter<string>({
      primary: { name: 'primary', connection: UNUSED, target: 'primary' },
      replicas: [],
      secrets: [SPEC_SECRET],
      wallClock: () => AT,
      observer: { tokenUnresolved: ({ error }) => unresolved.push(error.message) },
    });
    await router.close();
    const calls: string[] = [];
    const client: SqlCommandExecutor = {
      query: async (text: string) => {
        calls.push(text);
        return { rows: [primaryRow()], command: text.split(' ')[0] ?? '' };
      },
    };
    const token = await router.commitAndIssueToken(client);
    expect(calls).toEqual(['SAVEPOINT pg_replica_sync_commit', 'COMMIT']);
    expect(decode(token)).toEqual({ kind: 'unresolved', issuedAt: AT });
    expect(unresolved).toEqual(['ReplicaRouter is closed: a "primary only" token']);
  });

  it('issueToken after close(): a "primary only" token without a query; route() is a refusal (a new read is not started)', async () => {
    const router = makeRouter();
    await router.close();
    const calls: string[] = [];
    expect(decode(await router.issueToken(executorOf(primaryRow(), calls)))).toEqual({
      kind: 'unresolved',
      issuedAt: AT,
    });
    expect(calls).toEqual([]);
    await expect(router.route()).rejects.toThrow('ReplicaRouter is closed');
  });
});

describe('the observer and the counters', () => {
  it('a throwing getter of a hook does not fail route(), issueToken and the decision count', async () => {
    const observer = Object.defineProperties(
      {},
      Object.fromEntries(
        ['routed', 'probed', 'tokenUnresolved', 'confirmed'].map((key) => [
          key,
          {
            get(): never {
              throw new Error(`the getter ${key} failed`);
            },
          },
        ]),
      ),
    );
    const router = new ReplicaRouter<string>({
      primary: { name: 'primary', connection: UNUSED, target: 'primary' },
      replicas: [{ name: 'r1', connection: UNUSED, target: 'r1' }],
      secrets: [SPEC_SECRET],
      wallClock: () => AT,
      observer,
    });
    routers.push(router);
    expect(await router.route('garbage')).toMatchObject({
      role: 'primary',
      reason: ROUTE_REASON.tokenInvalid,
    });
    expect(decode(await router.issueToken(executorOf(primaryRow({ write_pending: true }))))).toMatchObject({
      kind: 'unresolved',
    });
    expect(router.stats().reads.primary).toBe(1);
  });

  it('the lag of each replica is known from creation as null (the primary is not in the list); stats() is serialized', () => {
    const router = new ReplicaRouter<string>({
      primary: { name: 'primary', connection: UNUSED, target: 'primary' },
      replicas: [
        { name: 'r1', connection: UNUSED, target: 'r1' },
        { name: 'r2', connection: UNUSED, target: 'r2' },
      ],
      secrets: [SPEC_SECRET],
    });
    routers.push(router);
    expect(router.stats().lagBytes).toEqual({ r1: null, r2: null });
    expect(Object.keys(router.stats().lagBytes)).toEqual(['r1', 'r2']);
    expect(JSON.parse(JSON.stringify(router.stats()))).toEqual(router.stats());
  });
});

describe('settings', () => {
  it.each([
    ['clock — NaN', { clock: () => Number.NaN }],
    ['clock — undefined', { clock: () => undefined as unknown as number }],
    ['clock is not a function', { clock: 5 as unknown as () => number }],
    ['wallClock — Infinity', { wallClock: () => Number.POSITIVE_INFINITY }],
    ['connectTimeoutMs — 0', { connectTimeoutMs: 0 }],
    ['connectTimeoutMs — 2³¹', { connectTimeoutMs: 2 ** 31 }],
  ])('%s is a refusal at creation', (_label, patch) => {
    expect(
      () =>
        new ReplicaRouter<string>({
          primary: { name: 'primary', connection: UNUSED, target: 'primary' },
          replicas: [],
          secrets: [SPEC_SECRET],
          ...patch,
        }),
    ).toThrow(InvalidReplicaSyncOptionsError);
  });

  it('a wallClock that broke after creation (not a number, negative) does not fail the token issue after a write: the moment is 0', async () => {
    const readings = [AT, Number.NaN, -5];
    const router = new ReplicaRouter<string>({
      primary: { name: 'primary', connection: UNUSED, target: 'primary' },
      replicas: [],
      secrets: [SPEC_SECRET],
      wallClock: () => readings.shift() ?? AT,
    });
    routers.push(router);
    for (let i = 0; i < 2; i += 1) {
      expect(decode(await router.issueToken(executorOf(primaryRow())))).toMatchObject({
        kind: 'position',
        issuedAt: 0,
      });
    }
  });

  it('optional fields passed as undefined are the defaults (exactOptionalPropertyTypes)', () => {
    const router = new ReplicaRouter<string>({
      primary: { name: 'primary', connection: UNUSED, target: 'primary', balanced: undefined },
      replicas: [],
      secrets: [SPEC_SECRET],
      stateTtlMs: undefined,
      probeTimeoutMs: undefined,
      connectTimeoutMs: undefined,
      observer: undefined,
      clock: undefined,
      wallClock: undefined,
    });
    routers.push(router);
    expect(router.stats().expiredTokens).toBe(0);
  });

  it('stateTtlMs above the ceiling, negative intervals and the token expiry are a refusal at creation', () => {
    const make = (patch: Record<string, number>) => () =>
      new ReplicaRouter<string>({
        primary: { name: 'primary', connection: UNUSED, target: 'primary' },
        replicas: [],
        secrets: [SPEC_SECRET],
        ...patch,
      });
    expect(make({ stateTtlMs: 1_001 })).toThrow(InvalidReplicaSyncOptionsError);
    expect(make({ stateTtlMs: 0 })).toThrow(InvalidReplicaSyncOptionsError);
    expect(make({ minProbeIntervalMs: -1 })).toThrow(InvalidReplicaSyncOptionsError);
    expect(make({ tokenTtlMs: 0 })).toThrow(InvalidReplicaSyncOptionsError);
    expect(make({ tokenTtlMs: 1.5 })).toThrow(InvalidReplicaSyncOptionsError);
    // Timer values are not greater than 2³¹−1: with a greater one Node would fire after 1 ms.
    expect(make({ probeTimeoutMs: 2 ** 31 })).toThrow(InvalidReplicaSyncOptionsError);
    expect(make({ catchUpPollMs: 2 ** 31 })).toThrow(InvalidReplicaSyncOptionsError);
    expect(make({ waitForCatchUpMs: 2 ** 31 - 1_000 })).toThrow(InvalidReplicaSyncOptionsError);
    expect(make({ probeTimeoutMs: 2 ** 31 - 1, waitForCatchUpMs: 1 })).toThrow(
      InvalidReplicaSyncOptionsError,
    );
    // Control: at the bounds it is accepted (and opens nothing).
    const accepted = new ReplicaRouter<string>({
      primary: { name: 'primary', connection: UNUSED, target: 'primary' },
      replicas: [],
      secrets: [SPEC_SECRET],
      stateTtlMs: 1_000,
      probeTimeoutMs: 1_000,
      waitForCatchUpMs: 2 ** 31 - 1 - 1_000,
      catchUpPollMs: 2 ** 31 - 1,
      minProbeIntervalMs: 0,
      tokenTtlMs: 1,
    });
    routers.push(accepted);
    expect(accepted.stats().expiredTokens).toBe(0);
  });
});

describe('the memory of token positions for the probe frequency ceiling', () => {
  const memoryOf = (router: ReplicaRouter<string>): Map<string, number> =>
    (router as unknown as { seenPositions: Map<string, number> }).seenPositions;
  const closedRouter = (): ReplicaRouter<string> => {
    const router = new ReplicaRouter<string>({
      primary: { name: 'primary', connection: UNUSED, target: 'primary' },
      // A node behind a closed port: the first probe is refused right away, the refusal lives in the cache — no probes after that.
      replicas: [{ name: 'r1', connection: UNUSED, target: 'r1' }],
      secrets: [SPEC_SECRET],
      wallClock: () => AT,
      unavailableRetryMs: 600_000,
    });
    routers.push(router);
    return router;
  };
  const tokenAt = (lsn: number, issuedAt = AT): string =>
    new TokenCodec([SPEC_SECRET]).encode({ systemId: '1', timeline: 1, lsn: BigInt(lsn) }, issuedAt);

  it('no more than POSITION_MEMORY positions: the keys come from clients, the one not seen for the longest time is evicted', async () => {
    const router = closedRouter();
    const total = REPLICA_SYNC_DEFAULTS.POSITION_MEMORY + 100;
    for (let i = 0; i < total; i += 1) {
      await router.route(tokenAt(i));
    }
    expect(memoryOf(router).size).toBe(REPLICA_SYNC_DEFAULTS.POSITION_MEMORY);
    expect(memoryOf(router).has('1/1/0')).toBe(false);
    expect(memoryOf(router).has(`1/1/${(total - 1).toString(16)}`)).toBe(true);
  });

  it('LRU: a position that is being read stays under a stream of new ones (FIFO would evict it first)', async () => {
    const router = closedRouter();
    const hot = tokenAt(0);
    await router.route(hot);
    for (let i = 1; i <= REPLICA_SYNC_DEFAULTS.POSITION_MEMORY * 2; i += 1) {
      await router.route(tokenAt(i));
      if (i % 100 === 0) {
        await router.route(hot);
      }
    }
    expect(memoryOf(router).has('1/1/0')).toBe(true);
    expect(memoryOf(router).size).toBe(REPLICA_SYNC_DEFAULTS.POSITION_MEMORY);
  });

  it('tokens of one position (different issue moments) are one memory entry', async () => {
    const router = closedRouter();
    for (let i = 0; i < 2_000; i += 1) {
      await router.route(tokenAt(i % 10, AT + i));
    }
    expect(memoryOf(router).size).toBe(10);
  });
});

describe('which "primary" reasons age', () => {
  it('a table over ALL values of ROUTE_REASON: only failover, a cluster substitution and "ahead of the primary" age', () => {
    const unsatisfiable = (ReplicaRouter as unknown as { UNSATISFIABLE: ReadonlySet<string> }).UNSATISFIABLE;
    const expected: Record<RouteReason, boolean> = {
      'replica-caught-up': false,
      'replica-within-lag': false,
      'no-replicas': false,
      'token-invalid': false,
      // The position is unknown — "as without a token" could lead to a replica without the write.
      'token-unresolved': false,
      'token-other-timeline': true,
      // Only by a primary probe started after the first encounter with the position (fallbackReason).
      'token-ahead-of-primary': true,
      'token-foreign': true,
      'no-replica-eligible': false,
      'primary-state-unknown': false,
    };
    expect(Object.keys(expected).sort()).toEqual(Object.values(ROUTE_REASON).sort());
    expect(
      Object.fromEntries(Object.values(ROUTE_REASON).map((reason) => [reason, unsatisfiable.has(reason)])),
    ).toEqual(expected);
  });
});
