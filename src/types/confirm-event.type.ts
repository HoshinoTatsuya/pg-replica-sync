import type { ExclusionReason } from './exclusion-reason.type';
import type { RouteDecision } from './route-decision.type';

/**
 * The outcome of `confirm` on the read connection. `reason` is why the read server did not
 * fit (`null` means it fitted); `error` means the confirmation query did not run
 * (a refusal, the time ceiling): then `reason` is `unavailable`.
 */
export interface ConfirmEvent {
  readonly decision: RouteDecision<unknown>;
  readonly confirmed: boolean;
  readonly reason: ExclusionReason | null;
  readonly error?: Error;
}
