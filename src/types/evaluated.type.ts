import type { ExclusionReason } from './exclusion-reason.type';
import type { ReplicaNode } from './replica-node.type';

/** A replica considered for a read: `reason === null` means it fits. */
export interface Evaluated<TTarget> {
  readonly node: string;
  readonly replica: ReplicaNode<TTarget>;
  readonly reason: ExclusionReason | null;
}
