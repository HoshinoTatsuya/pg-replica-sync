/**
 * The text of a thrown value that does not throw itself. An ordinary value is as
 * `String(value)` (for an error — "Name: message"), but `String()` on a value without
 * a prototype (`Object.create(null)`) or with a throwing `toString` /
 * `Symbol.toPrimitive` throws a TypeError — in the branch that handles a refusal.
 * Then `message` if it is a string, otherwise the object tag.
 */
export function valueText(value: unknown): string {
  try {
    return String(value);
  } catch {
    try {
      const message = (value as { message?: unknown } | null)?.message;
      return typeof message === 'string' ? message : Object.prototype.toString.call(value);
    } catch {
      return '[a value without text]';
    }
  }
}
