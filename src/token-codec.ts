import { createHmac, timingSafeEqual } from 'node:crypto';

import { TOKEN_FORMAT } from './constants/token-format.constant';
import { WAL_FORMAT } from './constants/wal-format.constant';
import { decodeCanonicalBase64Url } from './decode-canonical-base64url';
import { formatLsn } from './format-lsn';
import { InvalidReplicaSyncOptionsError } from './invalid-replica-sync-options.error';
import { parseLsn } from './parse-lsn';
import { secretWeakness } from './secret-weakness';
import type { DecodedToken } from './types/decoded-token.type';
import type { WalPosition } from './types/wal-position.type';

/**
 * A WAL position token for handing to a client (a header, a cookie, a context):
 * it is signed with HMAC-SHA256, so a forged or corrupted position
 * is not accepted. Everything that did not parse is `invalid`, and the router
 * reads from the primary: an illegible token does not fail the request and does not send it to a
 * replica. The token is not encrypted — a WAL position is not a secret, but it is not client data either.
 *
 * The token carries the issue moment (Unix epoch ms, the clock of the issuing process): by it
 * the router limits how long a token that no replica can satisfy
 * (without a position, from another timeline) holds the client on the primary.
 */
export class TokenCodec {
  private readonly keys: readonly Buffer[];

  constructor(secrets: readonly (string | Uint8Array)[]) {
    if (!Array.isArray(secrets) || secrets.length === 0) {
      throw new InvalidReplicaSyncOptionsError('secrets: at least one token signing key is required');
    }
    this.keys = secrets.map((secret: unknown, index) => {
      if (typeof secret !== 'string' && !(secret instanceof Uint8Array)) {
        throw new InvalidReplicaSyncOptionsError(
          `secrets[${index}]: a string or a Uint8Array is expected, got ${secret === null ? 'null' : typeof secret}`,
        );
      }
      const key = Buffer.from(secret);
      if (key.length < TOKEN_FORMAT.MIN_SECRET_BYTES) {
        throw new InvalidReplicaSyncOptionsError(
          `secrets[${index}]: the key is shorter than ${TOKEN_FORMAT.MIN_SECRET_BYTES} bytes (${key.length})`,
        );
      }
      // A key that is a repetition of a piece, a near-repeat or a handful of distinct bytes is not a key:
      // it is found by brute force. A dictionary key cannot be detected from here (secretWeakness).
      const weakness = secretWeakness(key);
      if (weakness !== null) {
        throw new InvalidReplicaSyncOptionsError(`secrets[${index}]: ${weakness} — not a key`);
      }
      return key;
    });
  }

  /**
   * Position → token; `null` gives a "position unknown" token: such a client reads from
   * the primary. `issuedAt` is the issue moment, whole Unix epoch ms.
   */
  encode(position: WalPosition | null, issuedAt: number): string {
    if (!Number.isSafeInteger(issuedAt) || issuedAt < 0) {
      throw new RangeError(`the issue moment is not a non-negative integer of ms: ${issuedAt}`);
    }
    let payload = `${TOKEN_FORMAT.UNRESOLVED_TAG}:${issuedAt}`;
    if (position !== null) {
      if (!WAL_FORMAT.SYSTEM_ID.test(position.systemId)) {
        throw new RangeError(`systemId is not a number: ${JSON.stringify(position.systemId)}`);
      }
      if (
        !Number.isInteger(position.timeline) ||
        position.timeline < 1 ||
        position.timeline > WAL_FORMAT.MAX_TIMELINE
      ) {
        throw new RangeError(`the timeline is outside 1..2³²−1: ${position.timeline}`);
      }
      payload = `${TOKEN_FORMAT.POSITION_TAG}:${position.systemId}:${position.timeline}:${formatLsn(position.lsn)}:${issuedAt}`;
    }
    const body = Buffer.from(payload, 'utf8').toString('base64url');
    const [signing] = this.keys;
    if (signing === undefined) {
      throw new InvalidReplicaSyncOptionsError('secrets: no signing key');
    }
    return `${TOKEN_FORMAT.VERSION}.${body}.${this.sign(signing, body).toString('base64url')}`;
  }

  decode(token: string): DecodedToken {
    if (token.length > TOKEN_FORMAT.MAX_LENGTH) {
      return TokenCodec.invalid(`longer than ${TOKEN_FORMAT.MAX_LENGTH} characters`);
    }
    const parts = token.split('.');
    const [version, body, signature] = parts;
    if (parts.length !== 3 || version === undefined || body === undefined || signature === undefined) {
      return TokenCodec.invalid('not three parts separated by dots');
    }
    if (version !== TOKEN_FORMAT.VERSION) {
      return TokenCodec.invalid(`version ${JSON.stringify(version.slice(0, 8))}`);
    }
    const mac = decodeCanonicalBase64Url(signature);
    if (mac === null || mac.length !== TOKEN_FORMAT.MAC_BYTES) {
      return TokenCodec.invalid('the signature is not in the form');
    }
    if (!this.keys.some((key) => timingSafeEqual(this.sign(key, body), mac))) {
      return TokenCodec.invalid('the signature does not match');
    }
    const payloadBytes = decodeCanonicalBase64Url(body);
    if (payloadBytes === null) {
      return TokenCodec.invalid('the payload is not in the form');
    }
    return this.parsePayload(payloadBytes.toString('utf8'));
  }

  private static invalid(detail: string): DecodedToken {
    return { kind: 'invalid', detail };
  }

  private static issuedAtOf(text: string | undefined): number | null {
    if (text === undefined || !TOKEN_FORMAT.ISSUED_AT_TEXT.test(text)) {
      return null;
    }
    const value = Number(text);
    return Number.isSafeInteger(value) ? value : null;
  }

  private sign(key: Buffer, body: string): Buffer {
    return createHmac('sha256', key).update(`${TOKEN_FORMAT.DOMAIN}\n${body}`).digest();
  }

  private parsePayload(payload: string): DecodedToken {
    const fields = payload.split(':');
    if (fields[0] === TOKEN_FORMAT.UNRESOLVED_TAG) {
      const issuedAt = TokenCodec.issuedAtOf(fields[1]);
      return fields.length === 2 && issuedAt !== null
        ? { kind: 'unresolved', issuedAt }
        : TokenCodec.invalid('the payload does not parse');
    }
    const [tag, systemId, timelineText, lsnText, issuedAtText] = fields;
    if (
      fields.length !== 5 ||
      tag !== TOKEN_FORMAT.POSITION_TAG ||
      systemId === undefined ||
      !WAL_FORMAT.SYSTEM_ID.test(systemId)
    ) {
      return TokenCodec.invalid('the payload does not parse');
    }
    const timeline = Number(timelineText);
    if (!WAL_FORMAT.TIMELINE_TEXT.test(timelineText ?? '') || timeline > WAL_FORMAT.MAX_TIMELINE) {
      return TokenCodec.invalid('the timeline does not parse');
    }
    const issuedAt = TokenCodec.issuedAtOf(issuedAtText);
    if (issuedAt === null) {
      return TokenCodec.invalid('the issue moment does not parse');
    }
    try {
      return {
        kind: 'position',
        position: { systemId, timeline, lsn: parseLsn(lsnText ?? '') },
        issuedAt,
      };
    } catch {
      return TokenCodec.invalid('the position does not parse');
    }
  }
}
