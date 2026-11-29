import { setTimeout as sleep } from 'node:timers/promises';

import { adminQuery } from './admin-query';
import { replayLsn } from './replay-lsn';

/**
 * Wait for the CONDITION "the replica replayed the position" — with a ceiling by time,
 * not by the number of polls: under load each poll (a new connection) takes longer,
 * and counting polls shrank the ceiling. The ceiling (20 s) is a margin for a loaded machine
 * and smaller than the test timeout, so a hang fails with this error with a reason, and
 * not with a jest timeout. It masks nothing: the wait is a spec preparation, not
 * an assertion about the router; the specs make "the replica did not catch up" with a pause or
 * an apply delay, not with time.
 *
 * The target must be REACHABLE — the end of a written record
 * (`reachablePrimaryLsn`), not the insert position after a segment switch.
 * The refusal names what the replica sees: received, replayed, the pause, the delay.
 */
export async function waitForReplay(replicaUrl: string, target: bigint, ceilingMs = 20_000): Promise<void> {
  const deadline = Date.now() + ceilingMs;
  let polls = 0;
  while (Date.now() < deadline) {
    polls += 1;
    if ((await replayLsn(replicaUrl)) >= target) {
      return;
    }
    await sleep(25);
  }
  const [state] = await adminQuery<Record<string, string>>(
    replicaUrl,
    `SELECT pg_last_wal_receive_lsn()::text AS received, pg_last_wal_replay_lsn()::text AS replayed,
       pg_get_wal_replay_pause_state() AS pause, current_setting('recovery_min_apply_delay') AS apply_delay`,
  );
  throw new Error(
    `the replica did not replay the position ${target} within ${ceilingMs} ms (${polls} polls): ${JSON.stringify(state)}`,
  );
}
