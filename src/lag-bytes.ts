/**
 * The replica lag behind the primary in bytes of WAL. The states are taken at different moments,
 * so a replica may turn out to be "ahead" of a primary position taken earlier —
 * that is zero, not a negative lag.
 */
export function lagBytes(primaryInsertLsn: bigint, replicaReplayLsn: bigint): bigint {
  const lag = primaryInsertLsn - replicaReplayLsn;
  return lag > 0n ? lag : 0n;
}
