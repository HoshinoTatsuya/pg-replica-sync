import type { ProbeOutcome } from './probe-outcome.type';

/** A node probe is done (for metrics: the number of probes, refusals, the latency). */
export interface ProbeEvent {
  readonly node: string;
  readonly outcome: ProbeOutcome;
  readonly durationMs: number;
}
