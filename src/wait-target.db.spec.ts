import { parseLsn } from './parse-lsn';
import { adminQuery } from './testing/admin-query';
import { reachablePrimaryLsn } from './testing/reachable-primary-lsn';
import { replayLsn } from './testing/replay-lsn';
import { replicationEnv } from './testing/replication-env';
import { waitForReplay } from './testing/wait-for-replay';

/**
 * The spec harness: the catch-up wait target must be REACHABLE. The flake
 * "the replica did not replay the position … in 400 polls" was not load: after
 * `pg_switch_wal` the primary insert position stands behind the header of a new segment
 * (+40 bytes), the replica stands at the boundary and catches up with it only with a background WAL
 * record (measured: 13 and 15 s with a wait ceiling of 10 s). Here are assertions about the
 * target itself, not about time: the target is not beyond the flushed WAL of the primary and equals
 * the insert position (the next token will get it).
 */
jest.setTimeout(60_000);

const env = replicationEnv();

const flushedLsn = async (): Promise<bigint> => {
  const [row] = await adminQuery<{ lsn: string }>(
    env.primary,
    'SELECT pg_current_wal_flush_lsn()::text AS lsn',
  );
  return parseLsn(row?.lsn ?? '');
};
const insertedLsn = async (): Promise<bigint> => {
  const [row] = await adminQuery<{ lsn: string }>(
    env.primary,
    'SELECT pg_current_wal_insert_lsn()::text AS lsn',
  );
  return parseLsn(row?.lsn ?? '');
};

afterEach(async () => {
  await adminQuery(env.replica1, 'SELECT pg_wal_replay_resume()');
});

describe('the catch-up wait target', () => {
  it('after pg_switch_wal: the target is not beyond the flushed WAL, equals the insert position, the replica passes it', async () => {
    await adminQuery(env.primary, 'SELECT pg_switch_wal()');
    const target = await reachablePrimaryLsn(env.primary);
    // The state after the marker: the insert position equals the flushed one (the next token will get it).
    expect(target).toBeLessThanOrEqual(await flushedLsn());
    expect(await insertedLsn()).toBe(target);
    // A 3 s ceiling is smaller than the cycle of the background transaction snapshot (15 s): the target is reached without it.
    await waitForReplay(env.replica1, target, 3_000);
    expect((await replayLsn(env.replica1)) >= target).toBe(true);
  });

  it('a paused replica — a wait refusal at the ceiling with the replica state, not a test timeout', async () => {
    await adminQuery(env.replica1, 'SELECT pg_wal_replay_pause()');
    await adminQuery(env.primary, 'SELECT pg_switch_wal()');
    const target = await reachablePrimaryLsn(env.primary);
    await expect(waitForReplay(env.replica1, target, 300)).rejects.toThrow(
      new RegExp(
        `the replica did not replay the position ${target} within 300 ms .*"pause":"(paused|pause requested)"`,
      ),
    );
  });
});
