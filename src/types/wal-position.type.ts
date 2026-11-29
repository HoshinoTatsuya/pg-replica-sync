/**
 * A WAL position of a specific cluster on a specific timeline. One position
 * without a timeline means nothing after a failover: on a new timeline the same
 * numbers mean other records.
 */
export interface WalPosition {
  /** `pg_control_system().system_identifier` — shared by the primary and its replicas. */
  readonly systemId: string;
  readonly timeline: number;
  /** A 64-bit position (`X/Y` → X·2³² + Y). */
  readonly lsn: bigint;
}
