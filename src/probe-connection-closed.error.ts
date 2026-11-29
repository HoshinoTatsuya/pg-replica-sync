/** A probe after `close()`: the connection is no longer opened. */
export class ProbeConnectionClosedError extends Error {
  override readonly name = 'ProbeConnectionClosedError';

  constructor(readonly node: string) {
    super(`the probe connection of the node ${node} is closed: the router is closed`);
  }
}
