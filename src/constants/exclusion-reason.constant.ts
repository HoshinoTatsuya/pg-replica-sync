import { deepFreeze } from '../deep-freeze';

/**
 * Why a replica did not fit this read. Every "could not determine"
 * is a separate value and an exclusion, not "fits".
 */
export const EXCLUSION_REASON = {
  /** The probe did not answer: a connection refusal, an error or the time ceiling. */
  unavailable: 'unavailable',
  /** `pg_is_in_recovery() = false`: the node became the primary. */
  promoted: 'promoted',
  /** WAL replay is paused (`pg_wal_replay_pause`). */
  paused: 'paused',
  /** The probe role does not see `pg_stat_wal_receiver` (pg_read_all_stats / pg_monitor is needed). */
  noStatsPrivilege: 'no-stats-privilege',
  /** The timeline could not be determined (the WAL receiver does not work). */
  timelineUnknown: 'timeline-unknown',
  /** The replica timeline is not the one of the token (or of the primary). */
  timelineMismatch: 'timeline-mismatch',
  /** A replica from another cluster (system identifier). */
  otherCluster: 'other-cluster',
  /** The state came but does not parse (the WAL position is empty or not in the `X/Y` form). */
  stateUnknown: 'state-unknown',
  /** The replay position is smaller than the token position. */
  behind: 'behind',
  /** Without a token: the lag is above the ceiling. */
  lagExceeded: 'lag-exceeded',
} as const;
deepFreeze(EXCLUSION_REASON);
