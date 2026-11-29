import { deepFreeze } from '../deep-freeze';

/**
 * The token form: `v2.<payload base64url>.<HMAC-SHA256 base64url>`.
 * The payload: `p:<system_identifier>:<timeline>:<X/Y>:<issued, epoch ms>` or
 * `u:<issued, epoch ms>` (the position could not be determined). Longer than the ceiling is a refusal
 * before parsing: the token comes from a client header or cookie, and there is no point in parsing
 * an arbitrary amount. `v1` tokens (without the issue moment) are `invalid`.
 */
export const TOKEN_FORMAT = {
  VERSION: 'v2',
  /** Domain separation of the signature: the same secret elsewhere does not give a valid signature here. */
  DOMAIN: 'pg-replica-sync/token/v2',
  MAX_LENGTH: 256,
  MIN_SECRET_BYTES: 32,
  /** A key with a lower empirical entropy of the byte histogram (bits for the whole key) is a refusal. */
  MIN_SECRET_HISTOGRAM_BITS: 64,
  /** A key that deflate compresses to fewer bits is a refusal (a near-repeat). */
  MIN_SECRET_COMPRESSED_BITS: 128,
  /** HMAC-SHA256. */
  MAC_BYTES: 32,
  /** The tag of a payload with a position. */
  POSITION_TAG: 'p',
  /** The tag of the payload of a token issued without a position. */
  UNRESOLVED_TAG: 'u',
  /** The issue moment: a decimal without leading zeros, no longer than 16 digits (≤ 2⁵³ is checked separately). */
  ISSUED_AT_TEXT: /^(0|[1-9][0-9]{0,15})$/,
} as const;
deepFreeze(TOKEN_FORMAT);
