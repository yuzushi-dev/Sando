import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const packageRoot = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(packageRoot, '../..');
const FIXTURES = path.join(import.meta.dirname, 'fixtures/test-isolated');
const MODULE = 'packages/sando/scripts/isolated-node-test.mjs';

// Both entry points share packages/sando/scripts/isolated-node-test.mjs; each case runs the real
// script. scripts/test-suite.mjs picks its files from the repo layout, so it runs from a copy of
// the layout whose package test directory holds only the fixture.
const ENTRIES = {
  'test-isolated': {
    prefix: 'sando-package-test-',
    run(outer, fixture, env) {
      return spawnSync(process.execPath, [
        path.join(packageRoot, 'scripts/test-isolated.mjs'), path.join(FIXTURES, fixture),
      ], { cwd: packageRoot, encoding: 'utf8', env, timeout: 60_000 });
    },
  },
  'test-suite': {
    prefix: 'sando-test-xdg-',
    run(outer, fixture, env) {
      const layout = path.join(outer, 'repo');
      for (const file of ['scripts/test-suite.mjs', MODULE]) {
        fs.mkdirSync(path.dirname(path.join(layout, file)), { recursive: true });
        fs.copyFileSync(path.join(repoRoot, file), path.join(layout, file));
      }
      const tests = path.join(layout, 'packages/sando/tests');
      fs.mkdirSync(tests, { recursive: true });
      fs.copyFileSync(path.join(FIXTURES, fixture), path.join(tests, fixture.replace(/\.mjs$/, '.test.mjs')));
      return spawnSync(process.execPath, [path.join(layout, 'scripts/test-suite.mjs'), 'package'], {
        cwd: outer, encoding: 'utf8', env, timeout: 60_000,
      });
    },
  },
};

function runEntry(t, entry, fixture, extraEnv = {}) {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-test-isolated-'));
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
  const parentTmp = path.join(outer, 'tmp');
  fs.mkdirSync(parentTmp);
  const report = path.join(outer, 'report.json');
  // NODE_TEST_CONTEXT would make the nested `node --test` report to this runner instead of exiting.
  const { NODE_TEST_CONTEXT, ...inherited } = process.env;
  const result = ENTRIES[entry].run(outer, fixture, {
    ...inherited, TMPDIR: parentTmp, TEST_ISOLATED_REPORT: report, ...extraEnv,
  });
  return { result, parentTmp, report };
}

for (const entry of Object.keys(ENTRIES)) {
  test(`${entry} exits 1 when a test fails`, (t) => {
    const { result } = runEntry(t, entry, 'fail.mjs');
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /fails on purpose/);
  });

  test(`${entry} exits non-zero when the test runner is killed by a signal`, (t) => {
    const { result } = runEntry(t, entry, 'signal.mjs', { TEST_ISOLATED_KILL_RUNNER: '1' });
    assert.equal(result.signal, null, 'the isolation script itself must not be the one killed');
    assert.equal(result.status, 1, result.stdout + result.stderr);
  });

  test(`${entry} exits 0, sandboxes HOME, XDG_*, CODEX_HOME and TMPDIR, and removes the sandbox`, (t) => {
    const { result, parentTmp, report } = runEntry(t, entry, 'pass.mjs');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const seen = JSON.parse(fs.readFileSync(report, 'utf8'));
    const sandbox = path.dirname(seen.HOME);
    assert.equal(path.dirname(sandbox), parentTmp);
    assert.ok(path.basename(sandbox).startsWith(ENTRIES[entry].prefix), sandbox);
    assert.equal(seen.HOME, path.join(sandbox, 'home'));
    assert.equal(seen.XDG_CONFIG_HOME, path.join(sandbox, 'config'));
    assert.equal(seen.XDG_STATE_HOME, path.join(sandbox, 'state'));
    assert.equal(seen.XDG_DATA_HOME, path.join(sandbox, 'data'));
    assert.equal(seen.XDG_CACHE_HOME, path.join(sandbox, 'cache'));
    assert.equal(seen.TMPDIR, path.join(sandbox, 'tmp'));
    assert.equal(seen.tmpdir, path.join(sandbox, 'tmp'));
    assert.equal(seen.CODEX_HOME, path.join(sandbox, 'codex'));
    assert.equal(fs.existsSync(sandbox), false);
    assert.deepEqual(fs.readdirSync(parentTmp), []);
  });

  test(`${entry} drops CLAUDE_PROJECT_DIR and SANDO_* except explicit opt-ins`, (t) => {
    const { result, report } = runEntry(t, entry, 'pass.mjs', {
      CLAUDE_PROJECT_DIR: '/nonexistent/claude-project',
      SANDO_EXEC_RECEIPT_DIR: '/nonexistent/receipts',
      SANDO_EXPERIMENT_ARM: 'control',
      SANDO_CODEX_BIN: '/nonexistent/codex',
      SANDO_METRICS_PATH: '/nonexistent/metrics.json',
      SANDO_SLICE_TEST_BINARY: '/nonexistent/slice',
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const seen = JSON.parse(fs.readFileSync(report, 'utf8'));
    assert.equal(seen.CLAUDE_PROJECT_DIR, null);
    assert.deepEqual(seen.sando, ['SANDO_CODEX_BIN', 'SANDO_SLICE_TEST_BINARY']);
  });
}

test('test-suite enables telemetry for the suite with DO_NOT_TRACK=0', (t) => {
  const { result, report } = runEntry(t, 'test-suite', 'pass.mjs', { DO_NOT_TRACK: '1' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(JSON.parse(fs.readFileSync(report, 'utf8')).DO_NOT_TRACK, '0');
});
