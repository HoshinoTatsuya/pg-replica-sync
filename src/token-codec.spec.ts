import { createHmac, randomBytes } from 'node:crypto';

import { TOKEN_FORMAT } from './constants/token-format.constant';
import { InvalidReplicaSyncOptionsError } from './invalid-replica-sync-options.error';
import { parseLsn } from './parse-lsn';
import { TokenCodec } from './token-codec';

const KEY_A = 'key-a-0123456789abcdefghijklmnopqrstuv';
const KEY_B = 'key-b-0123456789abcdefghijklmnopqrstuv';
const AT = 1_700_000_000_123;
const POSITION = { systemId: '7708384681250484264', timeline: 3, lsn: parseLsn('1/0') };

const forge = (
  key: string,
  payload: string,
  domain: string = TOKEN_FORMAT.DOMAIN,
  version: string = TOKEN_FORMAT.VERSION,
): string => {
  const body = Buffer.from(payload).toString('base64url');
  const mac = createHmac('sha256', key).update(`${domain}\n${body}`).digest('base64url');
  return `${version}.${body}.${mac}`;
};

describe('the position token', () => {
  it('a position, "without a position" and the issue moment survive encoding', () => {
    const codec = new TokenCodec([KEY_A]);
    expect(codec.decode(codec.encode(POSITION, AT))).toEqual({
      kind: 'position',
      position: POSITION,
      issuedAt: AT,
    });
    expect(codec.decode(codec.encode(null, AT))).toEqual({ kind: 'unresolved', issuedAt: AT });
    expect(codec.decode(codec.encode(null, 0))).toEqual({ kind: 'unresolved', issuedAt: 0 });
  });

  it('a signature with a foreign key is invalid', () => {
    const token = new TokenCodec([KEY_B]).encode(POSITION, AT);
    expect(new TokenCodec([KEY_A]).decode(token)).toMatchObject({ kind: 'invalid' });
  });

  it('rotation: the old key as the second one accepts the tokens it issued, the first one signs', () => {
    const old = new TokenCodec([KEY_A]).encode(POSITION, AT);
    const rotated = new TokenCodec([KEY_B, KEY_A]);
    expect(rotated.decode(old)).toEqual({ kind: 'position', position: POSITION, issuedAt: AT });
    expect(new TokenCodec([KEY_A]).decode(rotated.encode(POSITION, AT))).toMatchObject({ kind: 'invalid' });
  });

  it('every corruption of any character is invalid, none gives another position', () => {
    const codec = new TokenCodec([KEY_A]);
    const token = codec.encode(POSITION, AT);
    const results = [...token].map((char, index) => {
      const replacement = char === 'A' ? 'B' : 'A';
      return codec.decode(`${token.slice(0, index)}${replacement}${token.slice(index + 1)}`).kind;
    });
    expect(results.length).toBe(token.length);
    expect(results.every((kind) => kind === 'invalid')).toBe(true);
  });

  it('a position forgery without the key (the payload rewritten, the signature the same) is invalid', () => {
    const codec = new TokenCodec([KEY_A]);
    const [version, , mac] = codec.encode(POSITION, AT).split('.');
    const forgedBody = Buffer.from(`p:${POSITION.systemId}:3:0/0:${AT}`).toString('base64url');
    expect(codec.decode(`${version}.${forgedBody}.${mac}`)).toMatchObject({ kind: 'invalid' });
  });

  it('a token of the previous version (v1, domain v1, without the issue moment) is invalid, even signed with the same key', () => {
    const v1 = forge(KEY_A, `p:${POSITION.systemId}:3:1/0`, 'pg-replica-sync/token/v1', 'v1');
    expect(new TokenCodec([KEY_A]).decode(v1)).toMatchObject({ kind: 'invalid' });
    // A v1 payload under a v2 signature does not parse either: there is no issue moment.
    expect(new TokenCodec([KEY_A]).decode(forge(KEY_A, `p:${POSITION.systemId}:3:1/0`))).toMatchObject({
      kind: 'invalid',
    });
  });

  it.each([
    '',
    'garbage',
    'v2..',
    'v2.x.y',
    'v3.a.b',
    `${'v2.'}${'A'.repeat(TOKEN_FORMAT.MAX_LENGTH)}.x`,
    'v2.a.b.c',
  ])('an illegible one is invalid, not an exception: %j', (text) => {
    expect(new TokenCodec([KEY_A]).decode(text)).toMatchObject({ kind: 'invalid' });
  });

  it.each([
    `p:123:0:0/0:${AT}`,
    `p:123:01:0/0:${AT}`,
    `p:123:4294967296:0/0:${AT}`,
    `p:abc:1:0/0:${AT}`,
    `p:123:1:0/G:${AT}`,
    `p:123:1:0/0:${AT}:extra`,
    `q:123:1:0/0:${AT}`,
    'p:123:1:0/0',
    'p:123:1:0/0:',
    'p:123:1:0/0:01',
    'p:123:1:0/0:-1',
    'p:123:1:0/0:1.5',
    'p:123:1:0/0:9007199254740993',
    'u',
    'u:',
    'u:01',
    `u:${AT}:x`,
    'unresolved',
  ])('a signed but malformed payload is invalid: %s', (payload) => {
    expect(new TokenCodec([KEY_A]).decode(forge(KEY_A, payload))).toMatchObject({ kind: 'invalid' });
  });

  it('the timeline at the boundary: 2³²−1 is accepted, 2³² is not', () => {
    const codec = new TokenCodec([KEY_A]);
    expect(codec.decode(forge(KEY_A, `p:123:4294967295:0/0:${AT}`))).toEqual({
      kind: 'position',
      position: { systemId: '123', timeline: 4_294_967_295, lsn: 0n },
      issuedAt: AT,
    });
    expect(codec.decode(forge(KEY_A, `p:123:4294967296:0/0:${AT}`))).toMatchObject({ kind: 'invalid' });
    expect(codec.decode(codec.encode({ ...POSITION, timeline: 4_294_967_295 }, AT))).toMatchObject({
      kind: 'position',
    });
    expect(() => codec.encode({ ...POSITION, timeline: 4_294_967_296 }, AT)).toThrow(RangeError);
  });

  it('base64url only canonical: another notation of the same signature bytes is invalid', () => {
    const codec = new TokenCodec([KEY_A]);
    const token = codec.encode(POSITION, AT);
    const [version, body, mac] = token.split('.') as [string, string, string];
    // A 32-byte signature = 43 base64url characters: in the last one 4 bits are significant, the lowest 2 are zeros.
    // Raising the lowest bit of the last character gives the same bytes with lenient parsing.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = alphabet.indexOf(mac.at(-1) as string);
    const sloppyMac = `${mac.slice(0, -1)}${alphabet[last | 1]}`;
    expect(sloppyMac).not.toBe(mac);
    expect(Buffer.from(sloppyMac, 'base64url').equals(Buffer.from(mac, 'base64url'))).toBe(true);
    expect(codec.decode(`${version}.${body}.${sloppyMac}`)).toMatchObject({ kind: 'invalid' });
    // With "=" padding it is another string of the same bytes too.
    expect(codec.decode(`${version}.${body}.${mac}=`)).toMatchObject({ kind: 'invalid' });
    expect(codec.decode(token)).toMatchObject({ kind: 'position' });
  });

  it('the lower bound of the timeline: 1 is encoded and parsed, 0 is not', () => {
    const codec = new TokenCodec([KEY_A]);
    expect(codec.decode(codec.encode({ ...POSITION, timeline: 1 }, AT))).toEqual({
      kind: 'position',
      position: { ...POSITION, timeline: 1 },
      issuedAt: AT,
    });
    expect(() => codec.encode({ ...POSITION, timeline: 0 }, AT)).toThrow(RangeError);
  });

  it('an extra dot-separated part after a valid token is invalid, although the first three parts are signed correctly', () => {
    const codec = new TokenCodec([KEY_A]);
    const token = codec.encode(POSITION, AT);
    expect(codec.decode(`${token}.x`)).toMatchObject({ kind: 'invalid' });
    expect(codec.decode(`${token}.`)).toMatchObject({ kind: 'invalid' });
  });

  it('a payload in non-canonical base64url signed as is is invalid: another notation of the same bytes', () => {
    const codec = new TokenCodec([KEY_A]);
    // The payload length is not a multiple of 3: the lowest bits of the last base64url character are insignificant.
    const payload = `p:${POSITION.systemId}:3:1/0:${AT}`;
    expect(payload.length % 3).not.toBe(0);
    const canonical = Buffer.from(payload).toString('base64url');
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = alphabet.indexOf(canonical.at(-1) as string);
    const sloppy = `${canonical.slice(0, -1)}${alphabet[last | 1]}`;
    expect(sloppy).not.toBe(canonical);
    expect(Buffer.from(sloppy, 'base64url').equals(Buffer.from(canonical, 'base64url'))).toBe(true);
    const mac = createHmac('sha256', KEY_A).update(`${TOKEN_FORMAT.DOMAIN}\n${sloppy}`).digest('base64url');
    expect(codec.decode(`${TOKEN_FORMAT.VERSION}.${sloppy}.${mac}`)).toEqual({
      kind: 'invalid',
      detail: 'the payload is not in the form',
    });
  });

  it('the length ceiling: a signed token longer than 256 characters is invalid before parsing; not longer — it is parsed', () => {
    const codec = new TokenCodec([KEY_A]);
    const base = `p:${POSITION.systemId}:3:1/0:${AT}`;
    const padded = (pad: number): string => forge(KEY_A, `${base}${'0'.repeat(pad)}`);
    let pad = 0;
    while (padded(pad + 1).length <= TOKEN_FORMAT.MAX_LENGTH) {
      pad += 1;
    }
    expect(padded(pad).length).toBeLessThanOrEqual(TOKEN_FORMAT.MAX_LENGTH);
    expect(padded(pad + 1).length).toBeGreaterThan(TOKEN_FORMAT.MAX_LENGTH);
    // Not longer than the ceiling — it reached the payload parsing (the issue moment with zeros is another refusal reason).
    expect(codec.decode(padded(pad))).toEqual({ kind: 'invalid', detail: 'the issue moment does not parse' });
    expect(codec.decode(padded(pad + 1))).toEqual({
      kind: 'invalid',
      detail: `longer than ${TOKEN_FORMAT.MAX_LENGTH} characters`,
    });
  });

  it('a key shorter than 32 bytes, an empty list, not a string and not bytes, a key of one byte — a refusal at creation', () => {
    expect(() => new TokenCodec([])).toThrow(InvalidReplicaSyncOptionsError);
    expect(() => new TokenCodec(['short-key'])).toThrow(InvalidReplicaSyncOptionsError);
    expect(() => new TokenCodec([KEY_A, KEY_B.slice(0, 31)])).toThrow(InvalidReplicaSyncOptionsError);
    expect(() => new TokenCodec([undefined as unknown as string])).toThrow(InvalidReplicaSyncOptionsError);
    expect(() => new TokenCodec([null as unknown as string])).toThrow(InvalidReplicaSyncOptionsError);
    expect(() => new TokenCodec([42 as unknown as string])).toThrow(InvalidReplicaSyncOptionsError);
    expect(() => new TokenCodec(undefined as unknown as string[])).toThrow(InvalidReplicaSyncOptionsError);
    expect(() => new TokenCodec([new Uint8Array(32)])).toThrow('a repetition of a 1-byte piece');
    expect(() => new TokenCodec(['k'.repeat(32)])).toThrow('a repetition of a 1-byte piece');
    expect(() => new TokenCodec(['ab'.repeat(16)])).toThrow('a repetition of a 2-byte piece');
    expect(() => new TokenCodec(['0123456789abcdef'.repeat(2)])).toThrow('a repetition of a 16-byte piece');
    expect(() => new TokenCodec([KEY_A, new Uint8Array(64)])).toThrow(InvalidReplicaSyncOptionsError);
    // Control: a key where at least one byte differs does not count as a repetition (the refusal is for another reason).
    expect(() => new TokenCodec([`${'k'.repeat(31)}j`])).toThrow('too few distinct bytes');
  });

  it.each([
    ['one byte differs', `${'a'.repeat(31)}b`, 'too few distinct bytes'],
    ['hex: zeros and a one', `${'0'.repeat(63)}1`, 'too few distinct bytes'],
    ['a random string of two characters', 'abbabaabbbababbaabababbbaabbabab', 'too few distinct bytes'],
    ['two halves of one character each', `${'a'.repeat(16)}${'b'.repeat(16)}`, 'too few distinct bytes'],
    ['a near-repeat of an 8-byte piece', 'abcdefghabcdefghabcdXfghabcdefgh', 'compresses'],
  ])('a weak key is a refusal at creation: %s', (_label, key, reason) => {
    expect(() => new TokenCodec([key])).toThrow(InvalidReplicaSyncOptionsError);
    expect(() => new TokenCodec([key])).toThrow(reason);
  });

  it.each([
    ['32 random bytes', () => randomBytes(32)],
    ['hex of 16 random bytes (openssl rand -hex 16)', () => randomBytes(16).toString('hex')],
    ['base64 of 24 random bytes', () => randomBytes(24).toString('base64')],
    ['base64url of 32 random bytes', () => randomBytes(32).toString('base64url')],
  ])('the nearest legitimate twin — a random key is accepted: %s (500 keys)', (_label, make) => {
    for (let i = 0; i < 500; i += 1) {
      expect(() => new TokenCodec([make()])).not.toThrow();
    }
  });

  it('a key that the check does not tell apart is named in the README: a dictionary key and an alphabet enumeration are accepted', () => {
    // A limit of the check, not a defect: the entropy of a string cannot be measured, the key must be random.
    expect(() => new TokenCodec(['password1234567890password1234567'])).not.toThrow();
    expect(() => new TokenCodec(['abcdefghijklmnopqrstuvwxyz012345'])).not.toThrow();
  });

  it('a long key (64 KiB) is checked and accepted; a repetition of a long piece in it is found', () => {
    expect(() => new TokenCodec([randomBytes(1 << 16)])).not.toThrow();
    // A repetition of a long piece in a long key is still found.
    const chunk = randomBytes(1 << 12);
    expect(() => new TokenCodec([Buffer.concat([chunk, chunk, chunk])])).toThrow(
      'a repetition of a 4096-byte piece',
    );
  }, 10_000);

  it('a position and an issue moment outside the form are not encoded', () => {
    const codec = new TokenCodec([KEY_A]);
    expect(() => codec.encode({ ...POSITION, timeline: 0 }, AT)).toThrow(RangeError);
    expect(() => codec.encode({ ...POSITION, systemId: 'x' }, AT)).toThrow(RangeError);
    expect(() => codec.encode(POSITION, -1)).toThrow(RangeError);
    expect(() => codec.encode(POSITION, 1.5)).toThrow(RangeError);
    expect(() => codec.encode(null, Number.NaN)).toThrow(RangeError);
  });
});
