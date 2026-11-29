/**
 * The SQLSTATE of a refusal: the `code` field of the exception itself or of the first one in the `cause` chain
 * where it is five characters `[0-9A-Z]`. Wrappers (an ORM, an own access layer)
 * move the driver refusal into `cause` and set their own `code` differently or do not set it:
 * without walking the chain "no transaction" and "the transaction is in error" would not be recognised,
 * and instead of handling them a repeated throw would go out. The walk depth is bounded
 * (a chain with a cycle does not loop); a throwing getter means "there is no code".
 */
export function sqlStateOf(error: unknown): string | null {
  const maxDepth = 16;
  let current: unknown = error;
  try {
    for (let depth = 0; depth < maxDepth && typeof current === 'object' && current !== null; depth += 1) {
      const code = (current as { code?: unknown }).code;
      if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
        return code;
      }
      current = (current as { cause?: unknown }).cause;
    }
  } catch {
    return null;
  }
  return null;
}
