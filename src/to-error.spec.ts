import { toError } from './to-error';

/**
 * A thrown value whose `String()` throws (without a prototype, a throwing
 * `toString`) turns into an Error, not into a TypeError in the middle of handling a refusal:
 * `tokenAfterCommit` does not throw by contract, and the observer gets an error.
 */
describe('toError', () => {
  it.each([
    ['without a prototype', (): unknown => Object.create(null)],
    [
      'with a throwing toString',
      (): unknown => ({
        toString: () => {
          throw new Error('toString');
        },
      }),
    ],
  ])('the value %s is an Error with a text and the original value in cause', (_label, make) => {
    const value = make();
    const error = toError(value);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('[object Object]');
    expect(error.cause).toBe(value);
  });

  it('an Error stays as is; a string gives its text', () => {
    const original = new Error('x');
    expect(toError(original)).toBe(original);
    expect(toError('refusal').message).toBe('refusal');
  });
});
