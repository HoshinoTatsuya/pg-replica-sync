/** A node probe did not fit into the ceiling: the connection is torn, the node is considered unavailable. */
export class ProbeTimeoutError extends Error {
  override readonly name = 'ProbeTimeoutError';

  constructor(
    readonly node: string,
    readonly timeoutMs: number,
  ) {
    super(`the probe of the node ${node} did not answer within ${timeoutMs} ms`);
  }
}
