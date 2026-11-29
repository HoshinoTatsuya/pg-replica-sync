import { InvalidReplicaSyncOptionsError } from './invalid-replica-sync-options.error';

/** An integer in [min, max], otherwise a refusal at creation (NaN, a fraction and Infinity are a refusal too). */
export function requireInteger(
  name: string,
  value: number,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    const range = max === Number.MAX_SAFE_INTEGER ? `≥ ${min}` : `in ${min}..${max}`;
    throw new InvalidReplicaSyncOptionsError(`${name}: expected an integer ${range}, got ${value}`);
  }
  return value;
}
