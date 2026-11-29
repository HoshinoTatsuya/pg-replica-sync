/** The same node under another role (the role password equals its name — this is how the specs and the script create them). */
export function asRole(url: string, role: string): string {
  const parsed = new URL(url);
  parsed.username = role;
  parsed.password = role;
  return parsed.toString();
}
