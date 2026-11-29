import { WAL_FORMAT } from './constants/wal-format.constant';

/**
 * The timeline of a node: of replicas — the `received_tli` of the WAL receiver, of the primary — from
 * the WAL file name of the insert position. `null` means not determined.
 */
export function timelineOf(inRecovery: boolean, receivedTli: unknown, walFile: unknown): number | null {
  if (inRecovery) {
    const tli = typeof receivedTli === 'string' ? Number(receivedTli) : receivedTli;
    return typeof tli === 'number' && Number.isInteger(tli) && tli > 0 ? tli : null;
  }
  const match = typeof walFile === 'string' ? WAL_FORMAT.WAL_FILE.exec(walFile) : null;
  const tli = match?.[1] === undefined ? 0 : Number.parseInt(match[1], 16);
  return tli > 0 ? tli : null;
}
