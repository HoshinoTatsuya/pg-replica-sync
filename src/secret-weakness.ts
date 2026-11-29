import { deflateRawSync } from 'node:zlib';

import { TOKEN_FORMAT } from './constants/token-format.constant';
import { smallestPeriod } from './smallest-period';

/**
 * Why a signing key is not a key (`null` means no signs of weakness were found).
 * Three signs, each an UPPER estimate of what is found by brute force:
 *
 * - a repetition of a short piece (`'k'.repeat(32)`, `'ab'.repeat(16)`, a zero buffer):
 *   the period is no more than half the length;
 * - too few distinct bytes (`'a'×31+'b'`, `'0'×63+'1'`, a random string of two
 *   characters): the empirical entropy of the byte histogram × the length is less than
 *   `MIN_SECRET_HISTOGRAM_BITS`;
 * - a near-repeat (`'abcdefgh'×4` with one replacement): the key compresses (deflate) to
 *   less than `MIN_SECRET_COMPRESSED_BITS`.
 *
 * The thresholds are chosen so that random keys pass with a margin: 20 000 random
 * keys of each form (32 bytes, hex of 16 bytes, base64 of 24 bytes) give at least
 * 93 bits by the histogram and 240 bits after compression. A dictionary key, an alphabet
 * enumerated in order, a key from a password are not detected by this: the entropy of a string
 * cannot be measured from here — the key must be random bytes.
 */
export function secretWeakness(key: Uint8Array): string | null {
  const period = smallestPeriod(key);
  if (period <= key.length / 2) {
    return `the key is a repetition of a ${period}-byte piece`;
  }
  const counts = new Map<number, number>();
  for (const byte of key) {
    counts.set(byte, (counts.get(byte) ?? 0) + 1);
  }
  let bitsPerByte = 0;
  for (const count of counts.values()) {
    const share = count / key.length;
    bitsPerByte -= share * Math.log2(share);
  }
  const histogramBits = Math.floor(bitsPerByte * key.length);
  if (histogramBits < TOKEN_FORMAT.MIN_SECRET_HISTOGRAM_BITS) {
    return `too few distinct bytes in the key: ≈ ${histogramBits} bits by the histogram, at least ${TOKEN_FORMAT.MIN_SECRET_HISTOGRAM_BITS} are needed`;
  }
  const compressedBits = deflateRawSync(key, { level: 9 }).length * 8;
  if (compressedBits < TOKEN_FORMAT.MIN_SECRET_COMPRESSED_BITS) {
    return `the key compresses to ${compressedBits} bits (a near-repeat), at least ${TOKEN_FORMAT.MIN_SECRET_COMPRESSED_BITS} are needed`;
  }
  return null;
}
