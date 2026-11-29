import type { Client } from 'pg';

/**
 * Close the connection socket right away. `client.end()` sends Terminate and waits for the server:
 * on a frozen network it would hang until the TCP timeout and would hold the event loop.
 * The socket is taken by shape: in pg it is `client.connection.stream`.
 */
export function destroyClient(client: Client): void {
  const stream = (client as unknown as { connection?: { stream?: { destroy?: () => void } } }).connection
    ?.stream;
  stream?.destroy?.();
}
