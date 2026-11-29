import type { ExclusionReason } from './exclusion-reason.type';

/** A replica that did not fit a read, and why. */
export interface Exclusion {
  readonly node: string;
  readonly reason: ExclusionReason;
}
