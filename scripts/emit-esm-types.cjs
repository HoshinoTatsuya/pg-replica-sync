'use strict';
/**
 * ESM declarations for the `import` condition: each `dist/**\/*.d.ts` is copied into
 * `.d.mts` with explicit extensions of relative paths (`./x` → `./x.mjs`,
 * a directory → `./x/index.mjs`). The runtime stays one CJS — a second copy of the classes
 * does not appear; only the way the consumer's TypeScript resolves
 * dependencies FROM the package declarations changes.
 *
 * Why: the package is `"type": "commonjs"`, and its `.d.ts` take drizzle by the condition
 * `require` (`.d.cts`), while a consumer with `moduleResolution` bundler/nodenext-ESM
 * (and TypeScript 6 with `module: commonjs`) takes it by `import` (`.d.ts`). Two declaration files
 * of one installation are two different `Column` classes, and a table from
 * `defineOutboxTable` was not accepted by the consumer's drizzle functions (TS2345).
 * `.d.mts` is ESM by its extension, and drizzle resolves from it the same way as for
 * the consumer. The check is `scripts/consumer-matrix.sh`.
 *
 * A path that resolved neither to a file nor to a directory is a build refusal, not a
 * copy as is: an unresolved import in declarations would silently become `any`.
 */
const { readdirSync, readFileSync, statSync, existsSync, writeFileSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');

const DIST = resolve(__dirname, '..', 'dist');
const SPECIFIER = /(\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"]*)\2/g;

function declarations(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return declarations(path);
    }
    return name.endsWith('.d.ts') ? [path] : [];
  });
}

function esmSpecifier(file, specifier) {
  const base = resolve(dirname(file), specifier);
  if (existsSync(`${base}.d.ts`)) {
    return `${specifier}.mjs`;
  }
  if (existsSync(join(base, 'index.d.ts'))) {
    return `${specifier.replace(/\/$/, '')}/index.mjs`;
  }
  throw new Error(`${file}: the relative import "${specifier}" did not resolve to a declaration`);
}

let written = 0;
for (const file of declarations(DIST)) {
  const source = readFileSync(file, 'utf8');
  const esm = source
    .replace(SPECIFIER, (_match, head, quote, specifier) => `${head}${quote}${esmSpecifier(file, specifier)}${quote}`)
    .replace(/^\/\/# sourceMappingURL=.*$/m, '');
  writeFileSync(file.replace(/\.d\.ts$/, '.d.mts'), esm);
  written += 1;
}
if (written === 0) {
  throw new Error(`${DIST} has no declarations: the build failed or the directory is wrong`);
}
console.log(`ESM declarations: ${written}`);
