import { valueText } from './value-text';
/** A thrown value → an Error (anything can be thrown). */
export function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(valueText(value), { cause: value });
}
