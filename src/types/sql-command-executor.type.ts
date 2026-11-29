/**
 * The connection on which the write transaction runs: `pg.Client` or `pg.PoolClient`
 * (not a pool — with a pool COMMIT would go to a random connection). `command` is the answer
 * tag: for the `COMMIT` of a transaction with an error it is `ROLLBACK`. A driver that does not report the tag
 * fits: the transaction state before COMMIT is checked separately.
 */
export interface SqlCommandExecutor {
  query(
    text: string,
  ): Promise<{ readonly rows: readonly unknown[]; readonly command?: string | null | undefined }>;
}
