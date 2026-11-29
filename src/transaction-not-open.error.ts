/**
 * There is no open transaction on the connection passed to `commitAndIssueToken`:
 * COMMIT there would commit nothing (Postgres would answer with a warning with
 * the `COMMIT` tag), and the caller's transaction — if it is on another connection —
 * would stay open, and the token would be issued before its COMMIT. This happens with
 * a pool and with any wrapper that sends queries to a random connection.
 */
export class TransactionNotOpenError extends Error {
  override readonly name = 'TransactionNotOpenError';

  constructor() {
    super(
      'commitAndIssueToken: there is no open transaction on this connection — the client of the transaction in which the write went is required (not a pool and not a wrapper over a pool); a write without BEGIN — issueToken(client)',
    );
  }
}
