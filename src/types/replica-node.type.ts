import type { ClientConfig } from 'pg';

/**
 * A node: a name (a metric label), an address for the state probe and `target` — what
 * the caller reads from this node with (its own pool, drizzle, anything). The probe goes
 * through ITS OWN connection: it can be torn at the ceiling without touching the application pool.
 */
export interface ReplicaNode<TTarget> {
  readonly name: string;
  readonly connection: string | ClientConfig;
  readonly target: TTarget;
  /**
   * The address leads not to ONE server but to a balancer over several replicas
   * (a "read only" service, a proxy, a cloud read endpoint). The probe sees one
   * server, while a read goes to any of them, so a "replica" decision for such a node
   * must be confirmed on the read connection: `decision.mustConfirm` and
   * `router.confirm(decision, connection)`.
   */
  readonly balanced?: boolean | undefined;
}
