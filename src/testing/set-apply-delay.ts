import { adminQuery } from './admin-query';

/**
 * The `recovery_min_apply_delay` of a replica: WAL is received, but commits are applied
 * with a delay — the replica lags WITHOUT being paused. `null` removes the delay.
 */
export async function setApplyDelay(replicaUrl: string, delay: string | null): Promise<void> {
  await adminQuery(
    replicaUrl,
    delay === null
      ? 'ALTER SYSTEM RESET recovery_min_apply_delay'
      : `ALTER SYSTEM SET recovery_min_apply_delay = '${delay.replaceAll("'", "''")}'`,
  );
  await adminQuery(replicaUrl, 'SELECT pg_reload_conf()');
}
