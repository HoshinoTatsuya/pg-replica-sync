import { setImmediate as yieldMacrotask } from 'node:timers/promises';

import { notify } from './notify';

/**
 * A refusal of an observer hook fails neither the decision nor the process: a synchronous throw
 * is silenced, a refusal of an `async` hook too (without a handler it would be an
 * `unhandledRejection`, by default a crash of the process). Jest itself catches
 * an unhandled rejection and fails the test in which it happened, so
 * the first check goes red even without a listener; the third one checks the mechanism itself —
 * the rejection handler on the hook result.
 */
describe('the observer hook', () => {
  const unhandled: unknown[] = [];
  const listener = (reason: unknown): void => {
    unhandled.push(reason);
  };

  beforeEach(() => {
    unhandled.length = 0;
    process.on('unhandledRejection', listener);
  });

  afterEach(() => {
    process.off('unhandledRejection', listener);
  });

  it('an async hook with a refusal — neither an exception nor an unhandledRejection', async () => {
    const calls: number[] = [];
    expect(() =>
      notify(
        () => async (value: number) => {
          calls.push(value);
          throw new Error('the hook failed');
        },
        7,
      ),
    ).not.toThrow();
    // A promise rejection and the unhandledRejection event arrive within several macrotasks.
    for (let i = 0; i < 5; i += 1) {
      await yieldMacrotask();
    }
    expect(calls).toEqual([7]);
    expect(unhandled).toEqual([]);
  });

  it('a synchronous throw is swallowed; no hook — nothing', async () => {
    expect(() =>
      notify(
        () => () => {
          throw new Error('the hook failed');
        },
        1,
      ),
    ).not.toThrow();
    expect(() => notify(() => undefined, 1)).not.toThrow();
    await yieldMacrotask();
    expect(unhandled).toEqual([]);
  });

  it('the hook result is not a thenable (a number, a string, an object with a non-function then, null) — without touching it', () => {
    // biome-ignore lint/suspicious/noThenProperty: a non-function then is the subject of the check
    const thenNotFunction = { then: 5 };
    for (const result of [1, 'x', null, thenNotFunction, Object.freeze({})]) {
      expect(() => notify(() => () => result, 1)).not.toThrow();
    }
  });

  it('notify puts a rejection handler on a thenable hook result (otherwise nobody would accept its rejection)', () => {
    const handlers: unknown[] = [];
    const thenable = {
      // biome-ignore lint/suspicious/noThenProperty: a fake thenable is the subject of the check
      then(onFulfilled?: unknown, onRejected?: unknown) {
        handlers.push(onFulfilled, onRejected);
        return thenable;
      },
    };
    notify(() => () => thenable, 1);
    expect(handlers.length).toBe(2);
    expect(typeof handlers[1]).toBe('function');
  });

  it('the hook property is a throwing getter: swallowed, the hook is not called', () => {
    const observer = Object.defineProperty({}, 'routed', {
      get(): never {
        throw new Error('the getter failed');
      },
    }) as { readonly routed?: (value: number) => void };
    expect(() => notify(() => observer.routed, 1)).not.toThrow();
  });
});
