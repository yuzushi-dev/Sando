// Runs `node --test` with a throwaway HOME, XDG_* and CODEX_HOME, so a test that forgets to
// isolate its own spawned processes still cannot touch the real ~/.local/state/sando or ~/.codex.
// TMPDIR moves inside the sandbox too: Codex refuses to create its helper binaries when
// CODEX_HOME sits under the temp dir, and every test temp dir is then removed with the sandbox.
// CLAUDE_PROJECT_DIR and SANDO_* are dropped from the inherited env: they would point Sando state
// (artifacts, receipts, metrics) at real directories outside the sandbox. Opt-in test switches in
// KEEP survive only when the caller sets them explicitly.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const files = process.argv.slice(2);
if (files.length === 0) throw new Error('usage: node scripts/test-isolated.mjs <test files...>');

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-package-test-'));
const dirs = Object.fromEntries(['home', 'config', 'state', 'data', 'cache', 'codex', 'tmp']
  .map((name) => [name, path.join(sandbox, name)]));
for (const directory of Object.values(dirs)) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });

const KEEP = new Set(['SANDO_SLICE_TEST_BINARY']);
const inherited = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => KEEP.has(name) || (name !== 'CLAUDE_PROJECT_DIR' && !name.startsWith('SANDO_'))));

let result;
try {
  result = spawnSync(process.execPath, ['--test', ...files], {
    env: {
      ...inherited,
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
