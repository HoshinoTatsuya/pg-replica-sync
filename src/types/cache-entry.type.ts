import type { ProbeOutcome } from './probe-outcome.type';

/**
 * A state cache entry: the probe outcome, the moment after which it is evicted
 * (the cache clock), the probe number (it grows with each probe of the router: "taken after
 * the start of this read") and the moment of its start by the monotonic clock (the probe frequency
 * ceiling).
 */
export interface CacheEntry {
  readonly outcome: ProbeOutcome;
  readonly expiresAt: number;
  readonly seq: number;
  readonly startedAt: number;
}
