import type { Exclusion } from './exclusion.type';
import type { NodeRole } from './node-role.type';
import type { RouteReason } from './route-reason.type';

/** Where to read: the node, its `target`, the reason and why the other replicas did not fit. */
export interface RouteDecision<TTarget> {
  readonly role: NodeRole;
  readonly node: string;
  readonly target: TTarget;
  readonly reason: RouteReason;
  readonly excluded: readonly Exclusion[];
  /** How many replica polls went into waiting for catch-up (0 — did not wait). */
  readonly catchUpPolls: number;
  /**
   * The node is a balancer (`balanced: true`): the decision is proven about the probe server,
   * not about the read server. Reading is allowed only after `router.confirm(decision,
   * the read connection) === true`; otherwise from the primary.
   */
  readonly mustConfirm: boolean;
}
