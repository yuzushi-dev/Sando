// Fixture for tests/test-isolated.test.mjs: run by scripts/test-isolated.mjs and the root
// scripts/test-suite.mjs, it records the env the child test process sees and passes.
import fs from 'node:fs';
import os from 'node:os';
import test from 'node:test';

test('records the isolated environment', () => {
  const sando = Object.keys(process.env).filter((name) => name.startsWith('SANDO_')).sort();
  fs.writeFileSync(process.env.TEST_ISOLATED_REPORT, JSON.stringify({
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
    TMPDIR: process.env.TMPDIR,
    tmpdir: os.tmpdir(),
    CODEX_HOME: process.env.CODEX_HOME,
    CLAUDE_PROJECT_DIR: process.env.CLAUDE_PROJECT_DIR ?? null,
    DO_NOT_TRACK: process.env.DO_NOT_TRACK ?? null,
    sando,
  }));
});
