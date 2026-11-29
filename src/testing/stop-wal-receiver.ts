import { setTimeout as sleep } from 'node:timers/promises';

import { adminQuery } from './admin-query';

/**
 * Stop the WAL receiver of a replica — this way the replica sees an unreachable primary:
 * `primary_conninfo = ''`, the receiver goes away, `pg_stat_wal_receiver` is empty.
 * Returns a function that restores the previous `primary_conninfo` and waits
 * until the receiver shows the timeline again. The ceilings are by time, with a reason.
 */
export async function stopWalReceiver(replicaUrl: string): Promise<() => Promise<void>> {
  const [row] = await adminQuery<{ conninfo: string }>(
    replicaUrl,
    "SELECT current_setting('primary_conninfo') AS conninfo",
  );
  const conninfo = row?.conninfo ?? '';
  if (conninfo === '') {
    throw new Error('the replica has no primary_conninfo: there is nothing to stop');
  }
  const waitReceiver = async (running: boolean): Promise<void> => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const [state] = await adminQuery<{ tli: number | null }>(
        replicaUrl,
        'SELECT (SELECT received_tli FROM pg_stat_wal_receiver LIMIT 1) AS tli',
      );
      if ((state?.tli !== null && state?.tli !== undefined) === running) {
        return;
      }
      await sleep(50);
    }
    throw new Error(`the replica WAL receiver did not ${running ? 'start' : 'stop'} within 15 s`);
  };
  await adminQuery(replicaUrl, "ALTER SYSTEM SET primary_conninfo = ''");
  await adminQuery(replicaUrl, 'SELECT pg_reload_conf()');
  await waitReceiver(false);
  return async () => {
    await adminQuery(replicaUrl, `ALTER SYSTEM SET primary_conninfo = '${conninfo.replaceAll("'", "''")}'`);
    await adminQuery(replicaUrl, 'SELECT pg_reload_conf()');
    await waitReceiver(true);
  };
}
