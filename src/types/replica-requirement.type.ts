import type { WalPosition } from './wal-position.type';

/**
 * What is required from a replica for this read: catch up with the token position or (without
 * a token) not lag behind the primary more than the ceiling.
 */
export type ReplicaRequirement =
  | { readonly kind: 'position'; readonly position: WalPosition }
  | {
      readonly kind: 'lag';
      readonly systemId: string;
      readonly timeline: number;
      readonly primaryInsertLsn: bigint;
      readonly maxLagBytes: bigint;
    };
