import { parseLsn } from './parse-lsn';

/** A position from a server answer or `null` if there is none or it is not in the form. */
export function lsnOrNull(value: unknown): bigint | null {
  if (typeof value !== 'string') {
    return null;
  }
  try {
    return parseLsn(value);
  } catch {
    return null;
  }
}
