import type { ExclusionReason } from './exclusion-reason.type';
import type { RouteReason } from './route-reason.type';

/**
 * Counters since the router was created: the share of reads from replicas and the primary,
 * the reasons, the lag. The lag is the last measured one (bytes of WAL from the primary insert
 * position, a number; above 2⁵³ − 1 it is this ceiling), `null` means not yet
 * measured or not determined. The object is serialized by `JSON.stringify` as is.
 */
export interface RouterStats {
  readonly reads: { readonly replica: number; readonly primary: number };
  readonly reasons: Readonly<Partial<Record<RouteReason, number>>>;
  readonly exclusions: Readonly<Partial<Record<ExclusionReason, number>>>;
  readonly probes: { readonly ok: number; readonly failed: number };
  readonly lagBytes: Readonly<Record<string, number | null>>;
  /** Tokens older than `tokenTtlMs` that would otherwise hold a read on the primary — read as without a token. */
  readonly expiredTokens: number;
  /**
   * `confirm` on the read connection: confirmed / rejected and why. A "replica"
   * decision rejected here is already counted in `reads.replica` — the read
   * went to the primary; without this counter the share of the primary would not be visible.
   */
  readonly confirms: {
    readonly confirmed: number;
    readonly rejected: number;
    readonly reasons: Readonly<Partial<Record<ExclusionReason, number>>>;
  };
}
