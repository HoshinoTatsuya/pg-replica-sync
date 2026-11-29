/**
 * The addresses of the nodes of a real streaming replication (`scripts/with-replication.sh`):
 * the superuser test/test; pgbouncer — the application role app/app. No address is a refusal with an explanation, not a skip.
 */
export function replicationEnv(): {
  readonly primary: string;
  readonly replica1: string;
  readonly replica2: string;
  readonly replica3: string;
  /** pgbouncer in transaction mode over replica1 and replica2 (the app role). */
  readonly bouncerTx: string;
  /** A cascading replica: follows replica1. */
  readonly cascade: string;
  /** A replica only through the WAL archive (without a WAL receiver). */
  readonly archive: string;
} {
  const read = (name: string): string => {
    const value = process.env[name];
    if (value === undefined || value === '') {
      throw new Error(`${name} is not set: the specs run under scripts/with-replication.sh (pnpm test)`);
    }
    return value;
  };
  return {
    primary: read('PG_PRIMARY_URL'),
    replica1: read('PG_REPLICA1_URL'),
    replica2: read('PG_REPLICA2_URL'),
    replica3: read('PG_REPLICA3_URL'),
    bouncerTx: read('PG_BOUNCER_TX_URL'),
    cascade: read('PG_CASCADE_URL'),
    archive: read('PG_ARCHIVE_URL'),
  };
}
