import { deepFreeze } from '../deep-freeze';

/**
 * The node state probe is one query, the same for the primary and a replica.
 * Functions that fail in the "wrong" mode (`pg_get_wal_replay_pause_state` outside
 * recovery, `pg_walfile_name` in recovery) are under CASE: Postgres evaluates
 * a branch only when its condition holds (checked on 17).
 *
 * - The primary timeline comes from the WAL file name of the current insert position:
 *   `pg_control_checkpoint().timeline_id` after a promotion stays old until
 *   the next checkpoint (measured: promotion → 2 by WAL, 1 by checkpoint).
 * - The replica timeline is `pg_stat_wal_receiver.received_tli`; without
 *   pg_read_all_stats the column is empty (measured under a role without privileges), so the privilege
 *   is requested by the same query: "no privileges" and "the receiver is stopped" are different reasons.
 * - The primary position is `pg_current_wal_insert_lsn()`, not `pg_current_wal_lsn()`:
 *   with `synchronous_commit = off` the commit record may not be written yet,
 *   and the write position would be SMALLER than the end of the commit. The insert position is not.
 * - `write_pending`: the connection has the number of an unfinished transaction: a token
 *   issued before COMMIT would be smaller than the commit position, and a replica would "catch up with"
 *   it without this write. Such a token is not issued.
 * - `started_at` is the postmaster start moment in epoch seconds (not the `::text`
 *   of a timestamp: its form depends on the DateStyle and TimeZone of the session, and one and the
 *   same read and probe connection would give different instances): together with
 *   `system_identifier` this is the server instance. After a replica restart the replay position
 *   rolls back to minRecoveryPoint (measured: by 69–94 MB), and everything taken before
 *   the restart no longer applies to it.
 * - `wal_layout` is the alignment, the page size and the WAL segment size of the primary
 *   (`pg_control_init()`): by them an insert position right after a page header
 *   is reduced to the page boundary (`tokenLsn`).
 */
export const PROBE_SQL = {
  STATE: `SELECT pg_is_in_recovery() AS in_recovery,
  (SELECT system_identifier::text FROM pg_control_system()) AS system_id,
  extract(epoch FROM pg_postmaster_start_time())::text AS started_at,
  CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn()::text END AS replay_lsn,
  CASE WHEN pg_is_in_recovery() THEN pg_get_wal_replay_pause_state() END AS pause_state,
  CASE WHEN pg_is_in_recovery() THEN (SELECT received_tli FROM pg_stat_wal_receiver LIMIT 1) END AS received_tli,
  pg_has_role(current_user, 'pg_read_all_stats', 'USAGE') AS has_stats,
  CASE WHEN NOT pg_is_in_recovery() THEN pg_current_wal_insert_lsn()::text END AS insert_lsn,
  CASE WHEN NOT pg_is_in_recovery() THEN pg_walfile_name(pg_current_wal_insert_lsn()) END AS wal_file,
  CASE WHEN NOT pg_is_in_recovery() THEN pg_current_xact_id_if_assigned() IS NOT NULL END AS write_pending,
  CASE WHEN NOT pg_is_in_recovery() THEN (SELECT ARRAY[max_data_alignment, wal_block_size, bytes_per_wal_segment] FROM pg_control_init()) END AS wal_layout`,
} as const;
deepFreeze(PROBE_SQL);
