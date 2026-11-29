import type { ConfirmEvent } from './confirm-event.type';
import type { ProbeEvent } from './probe-event.type';
import type { RouteDecision } from './route-decision.type';

/**
 * Observation for metrics and logs. An observer refusal does not fail the routing:
 * an exception of a hook, a refusal of an `async` hook and a throwing getter of a hook property
 * are swallowed.
 */
export interface RouterObserver {
  readonly routed?: ((decision: RouteDecision<unknown>) => void) | undefined;
  readonly probed?: ((event: ProbeEvent) => void) | undefined;
  /** The position after the write could not be determined — a "primary only" token is issued. */
  readonly tokenUnresolved?: ((event: { readonly error: Error }) => void) | undefined;
  /** The outcome of `confirm` on the read connection (confirmed or why not). */
  readonly confirmed?: ((event: ConfirmEvent) => void) | undefined;
}
