import { WAL_FORMAT } from './constants/wal-format.constant';
import { InvalidLsnError } from './invalid-lsn.error';

/**
 * `X/Y` → a 64-bit position `X·2³² + Y`. Positions cannot be compared as strings:
 * `'10/0' < '9/0'` and `'0/FFFFFFFF' > '1/0'` lexicographically, while by WAL it is
 * the other way around. Everything not in the Postgres form is a refusal, not "zero".
 */
export function parseLsn(text: string): bigint {
  const match = WAL_FORMAT.LSN_TEXT.exec(text);
  if (match === null) {
    throw new InvalidLsnError(text);
  }
  const [, high = '', low = ''] = match;
  return (BigInt(`0x${high}`) << 32n) | BigInt(`0x${low}`);
}
