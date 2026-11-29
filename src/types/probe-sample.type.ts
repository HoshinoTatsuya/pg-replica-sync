import type { ProbeOutcome } from './probe-outcome.type';

/** The probe outcome and its number: a number greater than the one taken at the start of a read means the probe started after it. */
export interface ProbeSample {
  readonly outcome: ProbeOutcome;
  readonly seq: number;
}
