/** A router or token codec setting is wrong: a refusal at creation, not at the first read. */
export class InvalidReplicaSyncOptionsError extends Error {
  override readonly name = 'InvalidReplicaSyncOptionsError';
}
