import { adminQuery } from './admin-query';

/** How many connections with this `application_name` are open on the node (a superuser sees all). */
export async function countBackends(url: string, applicationName: string): Promise<number> {
  const [row] = await adminQuery<{ count: number }>(
    url,
    `SELECT count(*)::int AS count FROM pg_stat_activity WHERE application_name = '${applicationName.replaceAll("'", "''")}'`,
  );
  return row?.count ?? -1;
}
