import { WAL_FORMAT } from './constants/wal-format.constant';

/** A 64-bit position → `X/Y` in the Postgres form (`pg_lsn` accepts it back). */
export function formatLsn(value: bigint): string {
  if (value < 0n || value > WAL_FORMAT.MAX_LSN) {
    throw new RangeError(`the WAL position is outside 64 bits: ${value}`);
  }
  return `${(value >> 32n).toString(16).toUpperCase()}/${(value & 0xffffffffn).toString(16).toUpperCase()}`;
}
