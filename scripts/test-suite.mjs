import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const directories = {
  package: ['packages/sando/tests'],
  bundles: ['tests/adapters/claude', 'adapters/codex/sando/tests'],
}[process.argv[2]];

if (!directories) throw new Error('usage: node scripts/test-suite.mjs package|bundles');

const files = directories.flatMap((directory) => fs.readdirSync(path.join(root, directory))
  .filter((file) => file.endsWith('.test.mjs'))
  .sort()
  .map((file) => path.join(root, directory, file)));
// Same sandbox as packages/sando/scripts/test-isolated.mjs: throwaway HOME, XDG_*, CODEX_HOME and
// TMPDIR, so the Codex binary cannot write ~/.codex/tmp in the caller's HOME. TMPDIR sits inside the
// sandbox because Codex refuses to create its helper binaries when CODEX_HOME is under the temp dir.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-test-xdg-'));
const dirs = Object.fromEntries(['home', 'config', 'state', 'data', 'cache', 'codex', 'tmp']
  .map((name) => [name, path.join(sandbox, name)]));
for (const directory of Object.values(dirs)) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
let result;
try {
  result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...files], {
    cwd: root,
    env: {
      ...process.env,
      DO_NOT_TRACK: '0',
      HOME: dirs.home,
      XDG_CONFIG_HOME: dirs.config,
      XDG_STATE_HOME: dirs.state,
      XDG_DATA_HOME: dirs.data,
      XDG_CACHE_HOME: dirs.cache,
      CODEX_HOME: dirs.codex,
      TMPDIR: dirs.tmp,
    },
    stdio: 'inherit',
  });
} finally {
  fs.rmSync(sandbox, { recursive: true, force: true });
}
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
