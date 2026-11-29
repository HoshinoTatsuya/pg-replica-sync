import { deepFreeze } from '../deep-freeze';

/**
 * Why the read went where it went. The value is a metric label: the dictionary
 * is closed, each reason for going to the primary is named separately, so that "the replicas
 * lag" differs from "the token is broken" and from "could not determine".
 */
export const ROUTE_REASON = {
  /** The replica caught up with the token position. */
  replicaCaughtUp: 'replica-caught-up',
  /** Without a token: the replica lag is within the ceiling. */
  replicaWithinLag: 'replica-within-lag',
  /** No replicas are configured. */
  noReplicas: 'no-replicas',
  /** The token does not parse: the wrong form, the wrong signature, too long. */
  tokenInvalid: 'token-invalid',
  /** The token was issued without a position (the position after the write could not be determined). */
  tokenUnresolved: 'token-unresolved',
  /** The token is from another timeline than the primary's: there was a failover. */
  tokenOtherTimeline: 'token-other-timeline',
  /** The token position is ahead of the primary on the same timeline. */
  tokenAheadOfPrimary: 'token-ahead-of-primary',
  /** The token was issued by another cluster (the system identifier did not match). */
  tokenForeign: 'token-foreign',
  /** No replica fitted; why each did not is in `excluded`. */
  noReplicaEligible: 'no-replica-eligible',
  /** Without a token: the primary position or timeline could not be determined. */
  primaryStateUnknown: 'primary-state-unknown',
} as const;
deepFreeze(ROUTE_REASON);
