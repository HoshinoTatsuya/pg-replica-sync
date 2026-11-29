import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Repeat `read` while `still(value)` is true, but no longer than `ceilingMs`;
 * return the last value. For what arrives asynchronously (a termination of a
 * connection by the server — to the client). The ceiling is by time, not by the number of attempts;
 * if it did not happen, the previous value is returned, and the spec assertion goes red
 * by it, not by a jest timeout.
 */
export async function untilChanged<T>(
  read: () => Promise<T>,
  still: (value: T) => boolean,
  ceilingMs = 3_000,
): Promise<T> {
  const deadline = Date.now() + ceilingMs;
  let value = await read();
  while (still(value) && Date.now() < deadline) {
    await sleep(50);
    value = await read();
  }
  return value;
}
