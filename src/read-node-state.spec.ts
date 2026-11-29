import { InvalidReplicaSyncOptionsError } from './invalid-replica-sync-options.error';
import { lagBytes } from './lag-bytes';
import { lsnOrNull } from './lsn-or-null';
import { parseLsn } from './parse-lsn';
import { readNodeState } from './read-node-state';
import { requireInteger } from './require-integer';
import { timelineOf } from './timeline-of';
import { walLayoutOf } from './wal-layout-of';

const SYSTEM = '7708384681250484264';
const STARTED = '1794822000.123456';

/** A probe row of the primary and a replica as pg returns it (bigint and pg_lsn as text). */
const PRIMARY_ROW = {
  in_recovery: false,
  system_id: SYSTEM,
  started_at: STARTED,
  replay_lsn: null,
  pause_state: null,
  received_tli: null,
  has_stats: true,
  insert_lsn: '0/5002018',
  wal_file: '000000030000000000000005',
  write_pending: false,
  wal_layout: [8, 8192, 16_777_216],
};
const REPLICA_ROW = {
  in_recovery: true,
  system_id: SYSTEM,
  started_at: STARTED,
  replay_lsn: '0/5002000',
  pause_state: 'not paused',
  received_tli: 3,
  has_stats: true,
  insert_lsn: null,
  wal_file: null,
  write_pending: null,
  wal_layout: null,
};

/**
 * Parsing of a probe row: everything that did not parse is "could not determine"
 * (`null`, a pause), not an admission; an answer without a boolean `in_recovery` is a probe refusal.
 */
describe('a probe row → the node state', () => {
  it('primary: the insert position, the position for a token (a page boundary), the timeline from the WAL file name, the instance', () => {
    expect(readNodeState(PRIMARY_ROW)).toEqual({
      inRecovery: false,
      systemId: SYSTEM,
      instance: `${SYSTEM}@${STARTED}`,
      replayLsn: null,
      insertLsn: parseLsn('0/5002018'),
      tokenLsn: parseLsn('0/5002000'),
      timeline: 3,
      paused: false,
      hasStatsPrivilege: true,
      writePending: false,
    });
  });

  it('replica: the replay position, the receiver timeline, a pause only by the exact "not paused"', () => {
    expect(readNodeState(REPLICA_ROW)).toEqual({
      inRecovery: true,
      systemId: SYSTEM,
      instance: `${SYSTEM}@${STARTED}`,
      replayLsn: parseLsn('0/5002000'),
      insertLsn: null,
      tokenLsn: null,
      timeline: 3,
      paused: false,
      hasStatsPrivilege: true,
      writePending: false,
    });
    for (const pause of ['pause requested', 'paused', null, 'NOT PAUSED']) {
      expect(readNodeState({ ...REPLICA_ROW, pause_state: pause }).paused).toBe(true);
    }
  });

  it('not in the form is null, not an admission; the flags are only a strict true', () => {
    const state = readNodeState({
      ...REPLICA_ROW,
      system_id: '12a',
      started_at: '',
      replay_lsn: 'garbage',
      received_tli: 0,
      has_stats: 't',
    });
    expect(state.systemId).toBeNull();
    expect(state.instance).toBeNull();
    expect(state.replayLsn).toBeNull();
    expect(state.timeline).toBeNull();
    expect(state.hasStatsPrivilege).toBe(false);
    expect(readNodeState({ ...PRIMARY_ROW, write_pending: 'true' }).writePending).toBe(false);
    expect(readNodeState({ ...PRIMARY_ROW, write_pending: true }).writePending).toBe(true);
    expect(readNodeState({ ...PRIMARY_ROW, system_id: 123 }).systemId).toBeNull();
    expect(readNodeState({ ...PRIMARY_ROW, started_at: null }).instance).toBeNull();
    // The WAL layout did not parse — the position for a token equals the insert position.
    expect(readNodeState({ ...PRIMARY_ROW, wal_layout: null }).tokenLsn).toBe(parseLsn('0/5002018'));
  });

  it('the instance only with both signs: system_identifier and the start moment', () => {
    expect(readNodeState({ ...REPLICA_ROW, started_at: '' }).instance).toBeNull();
    expect(readNodeState({ ...REPLICA_ROW, started_at: 1_794_822_000 }).instance).toBeNull();
    expect(readNodeState({ ...REPLICA_ROW, system_id: null }).instance).toBeNull();
    expect(readNodeState(REPLICA_ROW).instance).toBe(`${SYSTEM}@${STARTED}`);
  });

  it('an answer without a boolean in_recovery is a probe refusal', () => {
    expect(() => readNodeState(undefined)).toThrow('in_recovery');
    expect(() => readNodeState({ ...PRIMARY_ROW, in_recovery: 'f' })).toThrow('in_recovery');
  });

  it('the timeline: a replica — an integer > 0 (a number or text), the primary — 8 digits of the WAL file name', () => {
    expect(timelineOf(true, 7, null)).toBe(7);
    expect(timelineOf(true, '7', null)).toBe(7);
    expect(timelineOf(true, 0, null)).toBeNull();
    expect(timelineOf(true, -1, null)).toBeNull();
    expect(timelineOf(true, 1.5, null)).toBeNull();
    expect(timelineOf(true, null, '000000030000000000000005')).toBeNull();
    expect(timelineOf(false, 7, '0000000A0000000000000005')).toBe(10);
    expect(timelineOf(false, null, '000000000000000000000005')).toBeNull();
    expect(timelineOf(false, null, 'garbage')).toBeNull();
    expect(timelineOf(false, null, 5)).toBeNull();
  });

  it('a position from an answer: only text in the X/Y form', () => {
    expect(lsnOrNull('1/0')).toBe(4_294_967_296n);
    expect(lsnOrNull('1/G')).toBeNull();
    expect(lsnOrNull(4_294_967_296)).toBeNull();
    expect(lsnOrNull(null)).toBeNull();
  });

  it('the WAL layout: three positive integers, the segment is a multiple of the page', () => {
    expect(walLayoutOf([8, 8192, 16_777_216])).toEqual({
      maxAlign: 8,
      blockSize: 8192,
      segmentSize: 16_777_216,
    });
    expect(walLayoutOf(['8', '8192', '16777216'])).toEqual({
      maxAlign: 8,
      blockSize: 8192,
      segmentSize: 16_777_216,
    });
    expect(walLayoutOf([8, 8192])).toBeNull();
    expect(walLayoutOf([8, 8192, 10_000])).toBeNull();
    expect(walLayoutOf([0, 8192, 16_777_216])).toBeNull();
    expect(walLayoutOf([8, -8192, 16_777_216])).toBeNull();
    expect(walLayoutOf('8,8192,16777216')).toBeNull();
  });
});

describe('settings and the lag', () => {
  it('an integer within the bounds inclusive; a fraction, NaN, infinity are a refusal', () => {
    expect(requireInteger('x', 1, 1, 3)).toBe(1);
    expect(requireInteger('x', 3, 1, 3)).toBe(3);
    expect(requireInteger('x', 0, 0)).toBe(0);
    for (const value of [0, 4, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => requireInteger('x', value, 1, 3)).toThrow(InvalidReplicaSyncOptionsError);
    }
    expect(() => requireInteger('x', -1, 0)).toThrow('expected an integer ≥ 0');
    expect(() => requireInteger('x', 4, 1, 3)).toThrow('expected an integer in 1..3');
  });

  it('the lag: a replica taken later than the primary and ahead of it is zero, not negative', () => {
    expect(lagBytes(10n, 4n)).toBe(6n);
    expect(lagBytes(10n, 10n)).toBe(0n);
    expect(lagBytes(10n, 15n)).toBe(0n);
  });
});
