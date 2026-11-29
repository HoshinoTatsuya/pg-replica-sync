/**
 * Call an observer hook; its refusal does not fail the routing. A hook can be
 * `async`: then the refusal comes as a rejected promise, not an exception, and without
 * a handler it would become an `unhandledRejection` — by default that crashes the process.
 * So the refusal of a returned promise (any thenable) is silenced too.
 * The hook is read by the `read` function INSIDE the protection: an observer property can be
 * a getter (a proxy, a lazy metrics object), and its exception is also a refusal of the
 * observer, not of the decision.
 */
export function notify<T>(read: () => ((event: T) => unknown) | undefined, event: T): void {
  try {
    const hook = read();
    if (typeof hook !== 'function') {
      return;
    }
    const result = hook(event);
    if (
      typeof result === 'object' &&
      result !== null &&
      typeof (result as PromiseLike<unknown>).then === 'function'
    ) {
      (result as PromiseLike<unknown>).then(undefined, () => undefined);
    }
  } catch {
    // the observer is not part of the decision
  }
}
