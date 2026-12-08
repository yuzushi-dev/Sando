// Shared sandbox for packages/sando/scripts/test-isolated.mjs and the root scripts/test-suite.mjs.
// Runs `node --test` with a throwaway HOME, XDG_* and CODEX_HOME, so a test that forgets to
// isolate its own spawned processes still cannot touch the real ~/.local/state/sando or ~/.codex.
// TMPDIR moves inside the sandbox too: Codex refuses to create its helper binaries when
// CODEX_HOME sits under the temp dir, and every test temp dir is then removed with the sandbox.
// CLAUDE_PROJECT_DIR and SANDO_* are dropped from the inherited env: they would point Sando state
// (artifacts, receipts, metrics) at real directories outside the sandbox. Opt-in test switches in
// KEEP survive only when the caller sets them explicitly (ci.yml sets SANDO_SLICE_TEST_BINARY;
// SANDO_CODEX_BIN points the Codex contract tests at a binary that is not on PATH).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const KEEP = new Set(['SANDO_CODEX_BIN', 'SANDO_SLICE_TEST_BINARY']);

export function inheritedEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env)
    .filter(([name]) => KEEP.has(name) || (name !== 'CLAUDE_PROJECT_DIR' && !name.startsWith('SANDO_'))));
}

// Sets process.exitCode: the runner's status, or 1 when it was killed by a signal.
export function runIsolatedNodeTest(files, { prefix, cwd, nodeArgs = [], env = {} }) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dirs = Object.fromEntries(['home', 'config', 'state', 'data', 'cache', 'codex', 'tmp']
    .map((name) => [name, path.join(sandbox, name)]));
  for (const directory of Object.values(dirs)) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  let result;
  try {
    result = spawnSync(process.execPath, ['--test', ...nodeArgs, ...files], {
      cwd,
      env: {
        ...inheritedEnv(),
        ...env,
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
}
