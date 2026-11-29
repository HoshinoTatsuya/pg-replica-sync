import type { WalPosition } from './wal-position.type';

/**
 * The outcome of parsing a token: a position, "issued without a position" or a parse refusal.
 * `issuedAt` is the issue moment, Unix epoch ms by the clock of the issuing process.
 */
export type DecodedToken =
  | { readonly kind: 'position'; readonly position: WalPosition; readonly issuedAt: number }
  | { readonly kind: 'unresolved'; readonly issuedAt: number }
  | { readonly kind: 'invalid'; readonly detail: string };
