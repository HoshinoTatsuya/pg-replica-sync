import { parseLsn } from '../parse-lsn';
import { adminQuery } from './admin-query';

/** The replica replay position. */
export async function replayLsn(replicaUrl: string): Promise<bigint> {
  const [row] = await adminQuery<{ lsn: string }>(replicaUrl, 'SELECT pg_last_wal_replay_lsn()::text AS lsn');
  if (row === undefined) {
    throw new Error('pg_last_wal_replay_lsn did not answer');
  }
  return parseLsn(row.lsn);
}
