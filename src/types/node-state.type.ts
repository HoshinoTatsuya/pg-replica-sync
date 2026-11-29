/**
 * What the probe learned about a node. `null` means "could not determine": a decision by such a
 * field is an exclusion of the replica, not an admission.
 */
export interface NodeState {
  readonly inRecovery: boolean;
  readonly systemId: string | null;
  /**
   * The server instance: `system_identifier` and the postmaster start moment. It changes
   * on every restart — a state taken before it no longer applies to the node.
   */
  readonly instance: string | null;
  /** Replica: the replay position; primary: null. */
  readonly replayLsn: bigint | null;
  /** Primary: the insert position; replica: null. */
  readonly insertLsn: bigint | null;
  /**
   * Primary: the position for a token — the insert position, and if it stands right after
   * a WAL page header (there is no record on the page yet), the page boundary:
   * the end of the last record, which the replica replays. If the WAL layout was not
   * determined — the insert position as is. Replica: null.
   */
  readonly tokenLsn: bigint | null;
  readonly timeline: number | null;
  /** Replica: a pause is requested or in effect; primary: false. */
  readonly paused: boolean;
  /** The probe role sees `pg_stat_wal_receiver`. */
  readonly hasStatsPrivilege: boolean;
  /** The probe connection has an open transaction with a write (a transaction number is assigned, COMMIT did not go through). */
  readonly writePending: boolean;
}
