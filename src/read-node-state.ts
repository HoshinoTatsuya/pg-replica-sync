import { WAL_FORMAT } from './constants/wal-format.constant';
import { lsnOrNull } from './lsn-or-null';
import { timelineOf } from './timeline-of';
import { tokenLsn } from './token-lsn';
import type { NodeState } from './types/node-state.type';
import { walLayoutOf } from './wal-layout-of';

/**
 * A probe row (`PROBE_SQL.STATE`) → the node state. Everything that did not parse
 * is `null` (and a pause is "paused"): "could not determine" then excludes
 * the replica. An answer without a boolean `in_recovery` is not a Postgres answer: a probe refusal.
 */
export function readNodeState(row: unknown): NodeState {
  const value = (row ?? {}) as Record<string, unknown>;
  const inRecovery = value.in_recovery;
  if (typeof inRecovery !== 'boolean') {
    throw new Error(`the probe returned something wrong: in_recovery = ${JSON.stringify(inRecovery)}`);
  }
  const systemId =
    typeof value.system_id === 'string' && WAL_FORMAT.SYSTEM_ID.test(value.system_id)
      ? value.system_id
      : null;
  const startedAt = typeof value.started_at === 'string' && value.started_at !== '' ? value.started_at : null;
  const insertLsn = inRecovery ? null : lsnOrNull(value.insert_lsn);
  return {
    inRecovery,
    systemId,
    instance: systemId === null || startedAt === null ? null : `${systemId}@${startedAt}`,
    replayLsn: inRecovery ? lsnOrNull(value.replay_lsn) : null,
    insertLsn,
    tokenLsn: insertLsn === null ? null : tokenLsn(insertLsn, walLayoutOf(value.wal_layout)),
    timeline: timelineOf(inRecovery, value.received_tli, value.wal_file),
    paused: inRecovery && value.pause_state !== WAL_FORMAT.NOT_PAUSED,
    hasStatsPrivilege: value.has_stats === true,
    writePending: value.write_pending === true,
  };
}
