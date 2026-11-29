import { randomBytes } from 'node:crypto';

import { smallestPeriod } from './smallest-period';

/** A check against the definition "`b[i] === b[i % p]` for all i" by brute force — on all strings up to length 9 over {a, b}. */
const byDefinition = (bytes: Buffer): number => {
  for (let period = 1; period < bytes.length; period += 1) {
    if (bytes.every((byte, index) => byte === bytes[index % period])) {
      return period;
    }
  }
  return bytes.length;
};

describe('the smallest period', () => {
  it('equals the definition on every string up to length 9 over two characters', () => {
    let checked = 0;
    for (let length = 1; length <= 9; length += 1) {
      for (let mask = 0; mask < 2 ** length; mask += 1) {
        const bytes = Buffer.from(Array.from({ length }, (_, i) => ((mask >> i) & 1 ? 98 : 97)));
        expect([bytes.toString(), smallestPeriod(bytes)]).toEqual([bytes.toString(), byDefinition(bytes)]);
        checked += 1;
      }
    }
    expect(checked).toBe(1_022);
  });

  it('an empty key gives 0, without a period — the length, an incomplete last repetition — the period', () => {
    expect(smallestPeriod(Buffer.alloc(0))).toBe(0);
    expect(smallestPeriod(Buffer.from('abcd'))).toBe(4);
    expect(smallestPeriod(Buffer.from('abcab'))).toBe(3);
  });

  it('is linear: on 4096 random bytes — no more than 4n byte reads (enumerating periods is ≈ n²/2)', () => {
    // A plain array behind a proxy: both indexes and generic array methods read bytes through get — the count is complete.
    const bytes = Array.from(randomBytes(4_096));
    let reads = 0;
    const counted = new Proxy(bytes, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^[0-9]+$/.test(key)) {
          reads += 1;
          return target[Number(key)];
        }
        const value = Reflect.get(target, key, receiver);
        return typeof value === 'function' ? value.bind(receiver) : value;
      },
    });
    expect(smallestPeriod(counted as unknown as Uint8Array)).toBe(4_096);
    expect(reads).toBeGreaterThan(4_096);
    expect(reads).toBeLessThanOrEqual(4 * 4_096);
  });
});
