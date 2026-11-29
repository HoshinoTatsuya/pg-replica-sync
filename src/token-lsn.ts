import type { WalLayout } from './types/wal-layout.type';

/**
 * The position for a token by the primary insert position.
 *
 * `pg_current_wal_insert_lsn()`, when the last record ended exactly on a
 * WAL page boundary (or right after a segment switch), stands BEHIND
 * the header of the new page, where there is no record yet, while the replica replay is
 * at the boundary itself (the end of the last record). A replica passed such a position
 * only with the next WAL record — on an idle primary this is a wait without an
 * upper bound. The header bytes are not record bytes: no record
 * ends inside it, so the page boundary is the same position "after
 * everything written", and the token takes it.
 *
 * The header sizes come from the server layout (`pg_control_init()`):
 * short = MAXALIGN(20), long (the first page of a segment) = MAXALIGN(36)
 * (24 and 40 with alignment 8). If the layout was not determined or the alignment
 * is neither 4 nor 8, the insert position as is: an error on the side of the primary.
 */
export function tokenLsn(insertLsn: bigint, layout: WalLayout | null): bigint {
  if (layout === null || (layout.maxAlign !== 4 && layout.maxAlign !== 8)) {
    return insertLsn;
  }
  const align = (size: number): bigint => BigInt(Math.ceil(size / layout.maxAlign) * layout.maxAlign);
  const shortHeader = align(20);
  const longHeader = align(36);
  const inSegment = insertLsn % BigInt(layout.segmentSize);
  if (inSegment === longHeader) {
    return insertLsn - longHeader;
  }
  if (inSegment >= BigInt(layout.blockSize) && insertLsn % BigInt(layout.blockSize) === shortHeader) {
    return insertLsn - shortHeader;
  }
  return insertLsn;
}
