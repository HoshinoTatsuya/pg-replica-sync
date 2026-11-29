import { parseLsn } from './parse-lsn';
import { tokenLsn } from './token-lsn';

const SEGMENT = 16 * 1024 * 1024;
const BLOCK = 8192;
const LAYOUT_8 = { maxAlign: 8, blockSize: BLOCK, segmentSize: SEGMENT };
const LAYOUT_4 = { maxAlign: 4, blockSize: BLOCK, segmentSize: SEGMENT };

/**
 * An insert position right after a WAL page header is reduced to the page
 * boundary — the end of the last record, which the replica replays; any
 * other position stays as is.
 */
describe('the token position by the insert position', () => {
  it('right after the long header of the first page of a segment (40 bytes) — the segment start', () => {
    expect(tokenLsn(parseLsn('0/5000028'), LAYOUT_8)).toBe(parseLsn('0/5000000'));
    expect(tokenLsn(parseLsn('1/28'), LAYOUT_8)).toBe(parseLsn('1/0'));
  });

  it('right after a short page header (24 bytes) — the page boundary', () => {
    expect(tokenLsn(parseLsn('0/5002018'), LAYOUT_8)).toBe(parseLsn('0/5002000'));
    expect(tokenLsn(parseLsn('0/5FFE018'), LAYOUT_8)).toBe(parseLsn('0/5FFE000'));
  });

  it('a position inside a record or after it — as is', () => {
    for (const lsn of [
      '0/5000029',
      '0/5000030',
      '0/5002019',
      '0/5002017',
      '0/5001FF8',
      '0/5000000',
      '0/5002000',
    ]) {
      expect(tokenLsn(parseLsn(lsn), LAYOUT_8)).toBe(parseLsn(lsn));
    }
  });

  it('24 bytes from the start of a SEGMENT are inside the long header, not a short one: as is', () => {
    expect(tokenLsn(parseLsn('0/5000018'), LAYOUT_8)).toBe(parseLsn('0/5000018'));
  });

  it('alignment 4 (a 32-bit build): headers of 20 and 36 bytes', () => {
    expect(tokenLsn(parseLsn('0/5000024'), LAYOUT_4)).toBe(parseLsn('0/5000000'));
    expect(tokenLsn(parseLsn('0/5002014'), LAYOUT_4)).toBe(parseLsn('0/5002000'));
    expect(tokenLsn(parseLsn('0/5002018'), LAYOUT_4)).toBe(parseLsn('0/5002018'));
    expect(tokenLsn(parseLsn('0/5000028'), LAYOUT_4)).toBe(parseLsn('0/5000028'));
  });

  it('the layout was not determined or the alignment is neither 4 nor 8 — as is (an error on the side of the primary)', () => {
    expect(tokenLsn(parseLsn('0/5000028'), null)).toBe(parseLsn('0/5000028'));
    expect(tokenLsn(parseLsn('0/5000028'), { ...LAYOUT_8, maxAlign: 16 })).toBe(parseLsn('0/5000028'));
    expect(tokenLsn(parseLsn('0/5002018'), { ...LAYOUT_8, maxAlign: 2 })).toBe(parseLsn('0/5002018'));
  });

  it('other page and segment sizes — by the server layout', () => {
    const layout = { maxAlign: 8, blockSize: 32_768, segmentSize: 64 * 1024 * 1024 };
    expect(tokenLsn(parseLsn('0/4000028'), layout)).toBe(parseLsn('0/4000000'));
    expect(tokenLsn(parseLsn('0/4008018'), layout)).toBe(parseLsn('0/4008000'));
    // 8 KiB is not a page boundary with a 32 KiB page.
    expect(tokenLsn(parseLsn('0/4002018'), layout)).toBe(parseLsn('0/4002018'));
  });
});
