import { resolve } from 'node:path';

import type { ArchConfig } from '@hoshinotatsuya/arch-gates';
import { rules } from '@hoshinotatsuya/arch-gates/rules';

/**
 * The gates that the packages of the family check in consumers, applied to the package itself.
 * Allowances for "one file, one entity" are a ratchet: `ARCH_UPDATE=1` only
 * lowers them to the fact; a new offender is added by editing the file by hand.
 */
const ARCH: ArchConfig = { root: resolve(__dirname, '..', '..') };

rules.oneDeclarationPerFile(ARCH, {
  allowlist: 'src/architecture/one-declaration-per-file.allowlist.json',
  minSample: 16,
});

rules.specsDoNotTimeWithWallClock(ARCH, {
  allowlist: 'src/architecture/wall-clock-in-specs.allowlist.json',
  minSample: 4,
});

rules.noEmptyDirectories(ARCH, { minVisited: 2 });

rules.typeCheckNotSuppressed(ARCH, { tsconfigs: { 'tsconfig.json': 20 } });

rules.noForbiddenScripts(ARCH, { scripts: ['Cyrillic'], allowFiles: ['README.ru.md'], minFiles: 100 });
