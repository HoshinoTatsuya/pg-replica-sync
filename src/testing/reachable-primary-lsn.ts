import { parseLsn } from '../parse-lsn';
import { adminQuery } from './admin-query';

/**
 * The primary position that a replica WILL replay for sure: the end of
 * the last WAL record written and flushed to disk. Everything the primary
 * wrote earlier lies before it.
 *
 * The insert position (`pg_current_wal_insert_lsn`) does not always fit for waiting:
 * right after `pg_switch_wal` and when the last record ended exactly on a
 * page boundary it stands BEHIND the header of the new page, where there is no record yet,
 * while the replica replay is at the boundary itself. A replica "catches up with" such a position
 * only with the next WAL record — a background snapshot of transactions once
 * per 15 s (measured: 13 and 15 s after a segment switch) — and a wait with
 * a 10 s ceiling sometimes passed and sometimes did not. Hence: write a marker
 * (a transactional message — its COMMIT flushes WAL to disk) and take the
 * position when the insert one equals the flushed one — it is both the end of a record and the
 * position that the next token will get.
 */
export async function reachablePrimaryLsn(primaryUrl: string): Promise<bigint> {
  let last = '';
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await adminQuery(primaryUrl, "SELECT pg_logical_emit_message(true, 'pg-replica-sync-spec', '')");
    const [row] = await adminQuery<{ inserted: string; flushed: string }>(
      primaryUrl,
      'SELECT pg_current_wal_insert_lsn()::text AS inserted, pg_current_wal_flush_lsn()::text AS flushed',
    );
    if (row === undefined) {
      throw new Error('the primary positions did not answer');
    }
    if (row.inserted === row.flushed) {
      return parseLsn(row.flushed);
    }
    last = `inserted ${row.inserted}, flushed ${row.flushed}`;
  }
  throw new Error(`the primary insert position did not equal the flushed one within 5 markers: ${last}`);
}
