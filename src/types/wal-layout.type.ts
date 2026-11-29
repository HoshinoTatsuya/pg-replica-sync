/** The server WAL layout (`pg_control_init()`): the alignment, the page size and the segment size, bytes. */
export interface WalLayout {
  readonly maxAlign: number;
  readonly blockSize: number;
  readonly segmentSize: number;
}
