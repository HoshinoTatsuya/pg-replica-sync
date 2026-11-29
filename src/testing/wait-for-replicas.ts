import { reachablePrimaryLsn } from './reachable-primary-lsn';
import { waitForReplay } from './wait-for-replay';

/**
 * The replicas replayed everything the primary wrote by the moment of the call (a marker and
 * a reachable position — `reachablePrimaryLsn`). The position of a token issued
 * earlier is passed too: the insert position is monotonic, the marker is written after the
 * token; a token issued right after equals this position.
 */
export async function waitForReplicas(primaryUrl: string, replicaUrls: readonly string[]): Promise<void> {
  const target = await reachablePrimaryLsn(primaryUrl);
  await Promise.all(replicaUrls.map((url) => waitForReplay(url, target)));
}
