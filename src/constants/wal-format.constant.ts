import { deepFreeze } from '../deep-freeze';

/** The forms of Postgres values that the package parses. Without the g flag: the regular expressions are shared. */
export const WAL_FORMAT = {
  /** `pg_lsn` in text: `X/Y`, 1–8 hexadecimal digits each. */
  LSN_TEXT: /^([0-9A-Fa-f]{1,8})\/([0-9A-Fa-f]{1,8})$/,
  /** A WAL file name: 8 digits of the timeline + 16 digits of the segment. */
  WAL_FILE: /^([0-9A-F]{8})[0-9A-F]{16}$/,
  /** `system_identifier` is a uint64 in decimal notation. */
  SYSTEM_ID: /^[0-9]{1,20}$/,
  /** The timeline in a token: a decimal without leading zeros. */
  TIMELINE_TEXT: /^[1-9][0-9]{0,9}$/,
  MAX_TIMELINE: 0xffffffff,
  MAX_LSN: (1n << 64n) - 1n,
  /** `pg_get_wal_replay_pause_state()` outside a pause; any other value is a pause. */
  NOT_PAUSED: 'not paused',
} as const;
deepFreeze(WAL_FORMAT);
