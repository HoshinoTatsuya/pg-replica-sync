/**
 * `COMMIT` did not commit: the transaction was in an error state, and Postgres answered
 * `ROLLBACK` without an exception. There is no write — and there must be no token after it.
 */
export class TransactionNotCommittedError extends Error {
  override readonly name = 'TransactionNotCommittedError';

  constructor(readonly command: string) {
    super(
      `COMMIT finished as ${JSON.stringify(command)}: the transaction is rolled back, the write did not go through`,
    );
  }
}
