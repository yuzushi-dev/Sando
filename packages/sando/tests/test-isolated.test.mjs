import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const packageRoot = path.resolve(import.meta.dirname, '..');
const WRAPPER = path.join(packageRoot, 'scripts/test-isolated.mjs');
const FIXTURES = path.join(import.meta.dirname, 'fixtures/test-isolated');

function runWrapper(t, fixture, extraEnv = {}) {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-test-isolated-'));
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
  const parentTmp = path.join(outer, 'tmp');
  fs.mkdirSync(parentTmp);
  const report = path.join(outer, 'report.json');
  // NODE_TEST_CONTEXT would make the nested `node --test` report to this runner instead of exiting.
  const { NODE_TEST_CONTEXT, ...inherited } = process.env;
  const result = spawnSync(process.execPath, [WRAPPER, path.join(FIXTURES, fixture)], {
    cwd: packageRoot,
    encoding: 'utf8',
    env: { ...inherited, TMPDIR: parentTmp, TEST_ISOLATED_REPORT: report, ...extraEnv },
  });
  return { result, parentTmp, report };
}

test('test-isolated exits 1 when a test fails', (t) => {
  const { result } = runWrapper(t, 'fail.mjs');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /fails on purpose/);
});

test('test-isolated exits 0, sandboxes HOME and TMPDIR, and removes the sandbox', (t) => {
  const { result, parentTmp, report } = runWrapper(t, 'pass.mjs');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const seen = JSON.parse(fs.readFileSync(report, 'utf8'));
  const sandbox = path.dirname(seen.HOME);
  assert.equal(path.dirname(sandbox), parentTmp);
  assert.match(path.basename(sandbox), /^sando-package-test-/);
  assert.equal(seen.HOME, path.join(sandbox, 'home'));
  assert.equal(seen.TMPDIR, path.join(sandbox, 'tmp'));
  assert.equal(seen.tmpdir, path.join(sandbox, 'tmp'));
  assert.equal(seen.CODEX_HOME, path.join(sandbox, 'codex'));
  assert.equal(fs.existsSync(sandbox), false);
  assert.deepEqual(fs.readdirSync(parentTmp), []);
});

test('test-isolated drops CLAUDE_PROJECT_DIR and SANDO_* except explicit opt-ins', (t) => {
  const { result, report } = runWrapper(t, 'pass.mjs', {
    CLAUDE_PROJECT_DIR: '/nonexistent/claude-project',
    SANDO_EXEC_RECEIPT_DIR: '/nonexistent/receipts',
    SANDO_EXPERIMENT_ARM: 'control',
    SANDO_METRICS_PATH: '/nonexistent/metrics.json',
    SANDO_SLICE_TEST_BINARY: '/nonexistent/slice',
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const seen = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.equal(seen.CLAUDE_PROJECT_DIR, null);
  assert.deepEqual(seen.sando, ['SANDO_SLICE_TEST_BINARY']);
});
