import { compareLsn } from './compare-lsn';
import { formatLsn } from './format-lsn';
import { InvalidLsnError } from './invalid-lsn.error';
import { parseLsn } from './parse-lsn';

/**
 * WAL positions are 64-bit numbers `X·2³² + Y`. The pairs below are chosen so that
 * a lexicographic comparison of the text gives the OPPOSITE answer: the mutation "compare
 * as strings" goes red on each of them.
 */
describe('a WAL position as a 64-bit number', () => {
  it.each([
    ['9/0', '10/0'],
    ['F/FFFFFFFF', '10/0'],
    ['A/0', '1F/0'],
    ['0/9', '0/10'],
    ['0/FFFFFFF', '0/10000000'],
    ['FFFFFFF/0', '10000000/0'],
    ['a/0', 'B/0'],
  ])('%s < %s, although as strings it is the other way around', (lower, higher) => {
    expect(lower > higher).toBe(true);
    expect(compareLsn(lower, higher)).toBe(-1);
    expect(compareLsn(higher, lower)).toBe(1);
    expect(compareLsn(parseLsn(lower), parseLsn(higher))).toBe(-1);
  });

  it('the 32-bit boundary: the lower half overflows into the upper one by exactly one', () => {
    expect(parseLsn('0/FFFFFFFF') + 1n).toBe(parseLsn('1/0'));
    expect(parseLsn('1/0')).toBe(4_294_967_296n);
    expect(parseLsn('FFFFFFFF/FFFFFFFF')).toBe((1n << 64n) - 1n);
    expect(parseLsn('0/0')).toBe(0n);
  });

  it('case does not matter, equal positions are equal', () => {
    expect(compareLsn('16/b374d848', '16/B374D848')).toBe(0);
    expect(compareLsn('0/00000010', '0/10')).toBe(0);
  });

  it('format is the inverse of parse, in the Postgres form', () => {
    for (const text of ['0/0', '0/FFFFFFFF', '1/0', '16/B374D848', 'FFFFFFFF/FFFFFFFF']) {
      expect(formatLsn(parseLsn(text))).toBe(text);
    }
    expect(() => formatLsn(-1n)).toThrow(RangeError);
    expect(() => formatLsn(1n << 64n)).toThrow(RangeError);
  });

  it.each([
    '',
    '0',
    '0/',
    '/0',
    '1/2/3',
    '123456789/0',
    '0/123456789',
    'G/0',
    ' 0/0',
    '0/0 ',
    '-1/0',
    '0x1/0',
  ])('not a position is a refusal, not zero: %j', (text) => {
    expect(() => parseLsn(text)).toThrow(InvalidLsnError);
  });
});
