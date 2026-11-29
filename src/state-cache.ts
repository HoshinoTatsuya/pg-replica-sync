import type { CacheEntry } from './types/cache-entry.type';
import type { Clock } from './types/clock.type';
import type { ProbeOutcome } from './types/probe-outcome.type';

/**
 * A cache of node states with a lifetime ceiling. The ceiling is checked not only on
 * read: expired entries are EVICTED on every access, and the keys are only
 * the nodes from the configuration, so the cache grows neither with time nor with input.
 * A probe refusal lives its own time (`failureTtlMs`): an unavailable node is not polled
 * on every read, and a frozen node does not delay every query by the probe ceiling.
 * `delete`: the probe connection of the node is lost (a server restart): the state taken through
 * it proves nothing anymore and does not live until the ceiling.
 *
 * The cache clock comes from outside (the `clock` option) and can step back (NTP, the clock of
 * the stand) or return a non-number. The ceiling of an entry is counted by the previous clock, and after
 * a step back by an hour it would live an extra hour — a pause or a promotion of the node would
 * go unnoticed. So a step back and a non-number evict ALL entries, and an entry is not stored on
 * a non-number: there is no cache until the clock returns a finite value.
 */
export class StateCache {
  private readonly entries = new Map<string, CacheEntry>();
  private last = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly nodes: ReadonlySet<string>,
    private readonly successTtlMs: number,
    private readonly failureTtlMs: number,
    private readonly clock: Clock,
  ) {}

  get(node: string): CacheEntry | undefined {
    this.evictExpired();
    return this.entries.get(node);
  }

  set(
    node: string,
    outcome: ProbeOutcome,
    probe: { readonly seq: number; readonly startedAt: number },
  ): void {
    if (!this.nodes.has(node)) {
      throw new Error(`the node ${JSON.stringify(node)} is not from the router configuration`);
    }
    const now = this.evictExpired();
    if (now === null) {
      return;
    }
    const ttl = outcome.ok ? this.successTtlMs : this.failureTtlMs;
    this.entries.set(node, {
      outcome,
      expiresAt: now + ttl,
      seq: probe.seq,
      startedAt: probe.startedAt,
    });
  }

  delete(node: string): void {
    this.entries.delete(node);
  }

  /** The number of live entries — for specs: eviction is visible without access to the internals. */
  get size(): number {
    this.evictExpired();
    return this.entries.size;
  }

  /** Evict the expired; return "now" by the cache clock or `null` if the clock did not give a number. */
  private evictExpired(): number | null {
    const now = this.clock();
    if (!Number.isFinite(now)) {
      this.entries.clear();
      return null;
    }
    if (now < this.last) {
      this.entries.clear();
    }
    this.last = now;
    for (const [node, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(node);
      }
    }
    return now;
  }
}
