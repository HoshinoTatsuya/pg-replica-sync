/** The text is not a WAL position in the `X/Y` form (1–8 hexadecimal digits each). */
export class InvalidLsnError extends Error {
  override readonly name = 'InvalidLsnError';

  constructor(readonly input: string) {
    super(
      `not a WAL position: ${JSON.stringify(input.slice(0, 40))} (X/Y is expected, 1–8 hexadecimal digits each)`,
    );
  }
}
