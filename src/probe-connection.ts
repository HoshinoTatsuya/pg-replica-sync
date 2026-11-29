import { Client, type ClientConfig } from 'pg';

import { REPLICA_SYNC_DEFAULTS } from './constants/replica-sync-defaults.constant';
import { destroyClient } from './destroy-client';
import { ProbeConnectionClosedError } from './probe-connection-closed.error';
import { ProbeTimeoutError } from './probe-timeout.error';

/**
 * An own probe connection to a node: lazy, one. A probe has two ceilings:
 *
 * - `timeoutMs` is the ceiling of ONE probe (connection establishment and the query together):
 *   if it does not fit, this probe is refused;
 * - `connectTimeoutMs` is the lifetime ceiling of a connection that did not get established or
 *   on which a query did not answer (from the start of the establishment or the query). A probe refused
 *   by its own ceiling does NOT tear the connection: the establishment and the query live until this
 *   ceiling. A slow but alive replica (establishment takes several RTTs, longer than
 *   the probe ceiling) this way gets a ready connection for the next probe instead of
 *   starting the establishment anew forever; a frozen one does not answer by this ceiling either —
 *   the connection is torn, the next probe opens a new one.
 *
 * A connection refusal (not a ceiling) closes exactly THE connection on which
 * the query was: a refusal of an old query does not tear an already new healthy one. A connection loss
 * not by our will (the server restarted, the network broke) is `onLost`: the state
 * taken through it proves nothing anymore. After `close()` the connection
 * is no longer opened: a query is refused right away.
 */
export class ProbeConnection {
  private client: Client | null = null;
  private ready: Promise<Client> | null = null;
  private closed = false;

  constructor(
    private readonly node: string,
    private readonly connection: string | ClientConfig,
    private readonly timeoutMs: number,
    private readonly onLost: () => void = () => undefined,
    private readonly connectTimeoutMs: number = REPLICA_SYNC_DEFAULTS.CONNECT_TIMEOUT_MS,
  ) {}

  async query(text: string): Promise<readonly unknown[]> {
    if (this.closed) {
      throw new ProbeConnectionClosedError(this.node);
    }
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ProbeTimeoutError(this.node, this.timeoutMs)), this.timeoutMs);
    });
    const { client, ready } = this.connected();
    let pending: Promise<unknown> | null = null;
    try {
      const connected = await Promise.race([ready, deadline]);
      const running = connected.query(text);
      pending = running;
      const result = await Promise.race([running, deadline]);
      return result.rows;
    } catch (error) {
      if (!(error instanceof ProbeTimeoutError)) {
        this.discard(client);
      } else if (pending !== null) {
        this.expireIfSilent(client, pending);
      }
      // The probe ceiling during establishment: the establishment is bounded by its own timer (`connected`).
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Close and never open again. An ongoing connection establishment is cut too. */
  async close(): Promise<void> {
    this.closed = true;
    const client = this.client;
    this.client = null;
    this.ready = null;
    if (client === null) {
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.timeoutMs);
    });
    try {
      await Promise.race([client.end().catch(() => undefined), deadline]);
    } finally {
      clearTimeout(timer);
      destroyClient(client);
    }
  }

  /**
   * The query did not fit into the probe ceiling: the connection lives until the query answers,
   * but no longer than `connectTimeoutMs` from its start (the probe ceiling has already passed).
   */
  private expireIfSilent(client: Client, pending: Promise<unknown>): void {
    const timer = setTimeout(() => this.discard(client), Math.max(0, this.connectTimeoutMs - this.timeoutMs));
    // The cleanup timer does not hold the process: close() closes the connection anyway.
    timer.unref();
    const settle = (): void => clearTimeout(timer);
    pending.then(settle, settle);
  }

  private connected(): { client: Client; ready: Promise<Client> } {
    if (this.client !== null && this.ready !== null) {
      return { client: this.client, ready: this.ready };
    }
    const config: ClientConfig =
      typeof this.connection === 'string'
        ? { connectionString: this.connection, application_name: REPLICA_SYNC_DEFAULTS.APPLICATION_NAME }
        : { application_name: REPLICA_SYNC_DEFAULTS.APPLICATION_NAME, ...this.connection };
    const client = new Client(config);
    // A termination of an idle connection by the server is an error event: without a listener it crashes the process.
    client.on('error', () => this.lose(client));
    client.on('end', () => this.lose(client));
    this.client = client;
    // An establishment that did not finish within its ceiling is cut (a frozen node).
    const connectTimer = setTimeout(() => this.discard(client), this.connectTimeoutMs);
    connectTimer.unref();
    const ready = client.connect().then(() => client);
    // A refusal of an establishment after the probe ceiling has no one to accept it: without a handler it is an unhandled rejection.
    ready.then(
      () => clearTimeout(connectTimer),
      () => {
        clearTimeout(connectTimer);
        this.discard(client);
      },
    );
    this.ready = ready;
    return { client, ready };
  }

  /** The connection is lost not by our will: report it if it was the current connection. */
  private lose(target: Client): void {
    const current = this.client === target;
    this.discard(target);
    if (current && !this.closed) {
      this.onLost();
    }
  }

  /** Close exactly `target`; it stops being the current one only if it was. */
  private discard(target: Client): void {
    if (this.client === target) {
      this.client = null;
      this.ready = null;
    }
    destroyClient(target);
  }
}
