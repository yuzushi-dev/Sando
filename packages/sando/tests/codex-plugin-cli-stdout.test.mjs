import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const CLI = path.resolve(import.meta.dirname, '../../../plugins/sando/cli.mjs');

function workspace(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sando-cli-stdout-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function isolatedEnv(t, extra = {}) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-cli-stdout-env-'));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  const home = path.join(sandbox, 'home');
  const configHome = path.join(sandbox, 'config');
  const stateHome = path.join(sandbox, 'state');
  const dataHome = path.join(sandbox, 'data');
  fs.mkdirSync(home, { recursive: true });
  return {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: configHome,
    XDG_STATE_HOME: stateHome,
    XDG_DATA_HOME: dataHome,
    DO_NOT_TRACK: '1',
    SANDO_METRICS_PATH: path.join(stateHome, 'metrics.json'),
    SANDO_COVERAGE_PATH: path.join(stateHome, 'coverage.json'),
    SANDO_PROVIDER_USAGE_PATH: path.join(stateHome, 'provider-usage.json'),
    SANDO_ACTIVE_SESSION_PATH: path.join(stateHome, 'active-session.json'),
    ...extra,
  };
}

function runCli(t, args, cwd) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: isolatedEnv(t, { SANDO_MODE: 'apply' }) });
}

// `cat f` is rewritten to `sando read -- f` on Codex, so stdout is read as the file's own
// content: the artifact disclosure must not occupy the first line. It still has to be on
// stdout, though, or the handle for recovering the elided middle never reaches the model.
test('read keeps the artifact disclosure off the first line and on the last', (t) => {
  const root = workspace(t);
  const lines = Array.from({ length: 4000 }, (_, index) => `line-${index}`);
  fs.writeFileSync(path.join(root, 'big.txt'), `${lines.join('\n')}\n`);

  const result = runCli(t, ['read', '--', 'big.txt'], root);
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout.split('\n');
  assert.equal(out[0], 'line-0');
  assert.equal(out.at(-1), '');
  // The line carries the recovery command as well as the handle: on this surface the structured
  // disclosure is never rendered, so the elided range has to travel on the line the model reads.
  // The command names the binary by absolute path -- `sando` is not on the model's PATH.
  assert.match(out.at(-2), /^\[sando\] artifact \.sando\/sando\/artifacts\/[0-9a-f]+\.txt \d+B recover: \S*\/bin\/sando artifact get --ref sando:sha256:[0-9a-f]+ --start-line \d+ --end-line \d+$/);
  assert.equal(out.filter((line) => line.startsWith('[sando] artifact ')).length, 1);
});

test('read without an artifact leaves stdout free of disclosure', (t) => {
  const root = workspace(t);
  fs.writeFileSync(path.join(root, 'small.txt'), 'only-line\n');

  const result = runCli(t, ['read', '--', 'small.txt'], root);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.split('\n')[0], 'only-line');
  assert.doesNotMatch(result.stdout, /\[sando\] artifact /);
});
