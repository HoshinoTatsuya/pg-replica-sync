/** base64url only in the canonical form: otherwise different strings would give the same token. */
export function decodeCanonicalBase64Url(text: string): Buffer | null {
  const bytes = Buffer.from(text, 'base64url');
  return bytes.toString('base64url') === text ? bytes : null;
}
