/**
 * Cuts off a pool at the type level: `pg.Pool` has connection counters, a transaction
 * client (`pg.Client`, `pg.PoolClient`) does not. A COMMIT through a pool would go to
 * a random connection; at runtime such a call is rejected anyway
 * (`TransactionNotOpenError`), and here already at compile time. A wrapper of the form
 * `{ query }` is not cut off by the type: only the runtime catches it.
 */
export interface NotAPool {
  readonly totalCount?: never;
  readonly idleCount?: never;
  readonly waitingCount?: never;
}
