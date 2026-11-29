import { adminQuery } from './admin-query';

/**
 * Terminate the connections with this `application_name` on the server. In the specs this is both
 * "the server lost the probe connection" and a cleanup: a connection that the code forgot
 * to close is terminated by the server, and the jest process does not hang on an open socket
 * (the mutation "close closes nothing" goes red by an assertion, not by a hang).
 *
 * The selection is in a subquery with `OFFSET 0`: Postgres does not promise the order of conditions in WHERE,
 * and `pg_terminate_backend(pid)` next to the filter could run
 * for EACH row of pg_stat_activity — together with its own connection and the walsenders.
 */
export async function terminateBackends(url: string, applicationName: string): Promise<number> {
  const name = applicationName.replaceAll("'", "''");
  const rows = await adminQuery<{ terminated: boolean }>(
    url,
    `SELECT pg_terminate_backend(pid) AS terminated FROM (
       SELECT pid FROM pg_stat_activity WHERE application_name = '${name}' AND pid <> pg_backend_pid() OFFSET 0
     ) AS chosen`,
  );
  return rows.filter((row) => row.terminated).length;
}
