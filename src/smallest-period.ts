/**
 * The smallest period of the bytes: the smallest `p ≥ 1` for which `bytes[i] === bytes[i % p]`
 * for all i (`bytes.length` if no shorter one was found). The Knuth–Morris–Pratt
 * prefix function: O(n). The previous enumeration of periods was O(n²) — a key of
 * 64 KB was checked for 10 s, and a long key from the configuration hung the process startup.
 */
export function smallestPeriod(bytes: Uint8Array): number {
  const n = bytes.length;
  if (n === 0) {
    return 0;
  }
  const border = new Uint32Array(n);
  for (let i = 1; i < n; i += 1) {
    let k = border[i - 1] ?? 0;
    while (k > 0 && bytes[i] !== bytes[k]) {
      k = border[k - 1] ?? 0;
    }
    if (bytes[i] === bytes[k]) {
      k += 1;
    }
    border[i] = k;
  }
  return n - (border[n - 1] ?? 0);
}
