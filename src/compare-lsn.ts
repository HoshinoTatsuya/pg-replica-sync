import { parseLsn } from './parse-lsn';

/**
 * Comparison of WAL positions as 64-bit numbers: -1, 0 or 1. Accepts the text
 * `X/Y` (parsed strictly) or an already parsed position. The single point of
 * position comparison in the package.
 */
export function compareLsn(left: string | bigint, right: string | bigint): -1 | 0 | 1 {
  const a = typeof left === 'bigint' ? left : parseLsn(left);
  const b = typeof right === 'bigint' ? right : parseLsn(right);
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}
