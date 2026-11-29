import type { NodeState } from './node-state.type';

/** The probe outcome: a state or a refusal (a connection, an error, the time ceiling, an illegible answer). */
export type ProbeOutcome =
  | { readonly ok: true; readonly state: NodeState }
  | { readonly ok: false; readonly error: Error };
