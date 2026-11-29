/**
 * What to run a query with: `pg.Client`, `pg.PoolClient`, `pg.Pool` — or anything
 * of the same shape. Structurally, so that a second copy of `pg` in a monorepo
 * fits the same way.
 */
export interface SqlQueryExecutor {
  query(text: string): Promise<{ readonly rows: readonly unknown[] }>;
}
