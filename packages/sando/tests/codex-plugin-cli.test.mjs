import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '../../../plugins/sando');
const launcher = path.join(root, 'bin/sando');
const policy = JSON.stringify({ mode: 'apply', maxInlineBytes: 256, maxArtifactBytes: 4096, redact: true });

function isolatedEnv(t, extra = {}) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-cli-env-'));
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

function run(t, cwd, args, extraEnv = {}) {
  return spawnSync(launcher, args, {
    cwd, encoding: 'utf8', env: isolatedEnv(t, { SANDO_POLICY: policy, ...extraEnv }),
  });
}

test('CLI read bounds, redacts, and persists a recoverable artifact', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-cli-read-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'fixture.txt'), `secret=hidden\n${'middle\n'.repeat(80)}tail-fact\n`);

  const result = run(t, cwd, ['read', '--', 'fixture.txt']);

  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /hidden/);
  assert.match(result.stdout, /\[sando\] display redacted; Sando did not sanitize source files\n$/);
  assert.equal((result.stdout.match(/\[sando\] display redacted/g) ?? []).length, 1);
  // The disclosure trails the content so stdout's first line stays faithful to the file the
  // rewritten shell command asked for.
  assert.doesNotMatch(result.stdout.split('\n')[0], /\[sando\] artifact /);
  const artifact = result.stdout.match(/\.sando\/sando\/artifacts\/[^\s]+\.txt/)?.[0];
  assert.ok(artifact, result.stdout);
  assert.equal(fs.readFileSync(path.join(cwd, artifact), 'utf8').includes('secret=[REDACTED]'), true);
  assert.equal(fs.statSync(path.join(cwd, artifact)).mode & 0o777, 0o600);
});

test('CLI grep returns bounded literal matches', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-cli-grep-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'fixture.txt'), 'needle\nother\n');

  const result = run(t, cwd, ['grep', '-F', '--', 'needle', 'fixture.txt']);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /fixture\.txt:1:needle/);
});

test('CLI grep returns status 1 when there are no matches', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-cli-grep-miss-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'fixture.txt'), 'needle\n');

  const result = run(t, cwd, ['grep', '-F', '--', 'missing', 'fixture.txt']);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /\(no matches\)/);
});

test('CLI grep keeps positional -F after the option separator', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-cli-grep-positional-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'fixture.txt'), '-F\n');

  const result = run(t, cwd, ['grep', '-F', '--', '-F', 'fixture.txt']);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /fixture\.txt:1:-F/);
  const wrapperSeparated = run(t, cwd, ['grep', '--', '-F', 'fixture.txt']);
  assert.equal(wrapperSeparated.status, 0, wrapperSeparated.stderr);
  assert.match(wrapperSeparated.stdout, /fixture\.txt:1:-F/);
});

test('CLI exec keeps the inherited sandbox path and redacts output', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-cli-exec-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const script = "require('fs').writeFileSync('marker.txt', 'ok'); process.stdout.write('Authorization: Bearer hidden')";

  const result = run(t, cwd, ['exec', '--', process.execPath, '-e', script]);

  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /hidden/);
  assert.match(result.stdout, /exit_code=0/);
  assert.equal(fs.readFileSync(path.join(cwd, 'marker.txt'), 'utf8'), 'ok');
});

test('CLI exec writes stream headers only when stderr is present', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-cli-exec-lean-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const status = '[sando exec exit_code=0 signal=none timed_out=false tty=false]';
  const exec = (script) => run(t, cwd, ['exec', '--', process.execPath, '-e', script]).stdout;

  assert.equal(exec(''), `${status}\n`);
  assert.equal(exec("process.stdout.write('a\\n')"), `${status}\na\n\n`);
  assert.equal(exec("process.stdout.write('a\\n'); process.stderr.write('b\\n')"), `${status}\nstdout:\na\n\nstderr:\nb\n\n`);
  // Bare stdout that looks like the two-stream form keeps its headers, so it stays unambiguous.
  assert.equal(exec("process.stdout.write('stdout:\\nx')"), `${status}\nstdout:\nstdout:\nx\nstderr:\n\n`);
});

test('CLI exec stops capture at the configured artifact limit', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-cli-cap-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const boundedPolicy = JSON.stringify({ mode: 'apply', maxInlineBytes: 128, maxArtifactBytes: 256, redact: true });
  const result = spawnSync(path.join(root, 'bin/sando'), ['exec', '--', 'sh', '-c', "head -c 100000 /dev/zero | tr '\\0' x; printf ok > after.txt"], {
    cwd, encoding: 'utf8', env: isolatedEnv(t, { SANDO_POLICY: boundedPolicy }),
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /sando exec output bounded at 256 bytes/);
  assert.equal(fs.readFileSync(path.join(cwd, 'after.txt'), 'utf8'), 'ok');
});

test('Codex adapter CLI exposes provider accounting while slim plugin CLI rejects removed subcommands', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-cli-accounting-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const providerPath = path.join(cwd, 'provider-usage.json');
  fs.writeFileSync(providerPath, JSON.stringify({
    schema: 'sando-provider-usage/v1', version: 1, timezone: 'UTC', records: [{
      eventKey: 'usage:1', schema: 'sando-provider-usage/v1', version: 1,
      host: 'codex', source: 'test', sessionId: 'session-1', turnId: 'turn-1',
      at: '2026-08-28T10:00:00.000Z', inputTokens: 100, cachedInputTokens: 20,
      cacheWriteInputTokens: 10, outputTokens: 5, reasoningOutputTokens: 2,
      totalTokens: 105, totalCostUsd: 0.02, costSource: 'host-reported',
    }],
  }));

  const adapterLauncher = path.resolve(import.meta.dirname, '../../../adapters/codex/sando/bin/sando');
  const adapterResult = spawnSync(adapterLauncher, ['accounting', '--json'], {
    cwd, encoding: 'utf8', env: isolatedEnv(t, { SANDO_POLICY: policy, SANDO_PROVIDER_USAGE_PATH: providerPath }),
  });
  assert.equal(adapterResult.status, 0, adapterResult.stderr);
  const report = JSON.parse(adapterResult.stdout);
  assert.equal(report.cost.status, 'host-reported');
  assert.equal(report.totalCostUsd, 0.02);

  for (const args of [['accounting', '--json'], ['context', 'audit'], ['context', 'gateway-gate']]) {
    const pluginResult = run(t, cwd, args, { SANDO_PROVIDER_USAGE_PATH: providerPath });
    assert.equal(pluginResult.status, 2);
    assert.match(pluginResult.stderr, /usage: sando \{read\|grep\|exec\|artifact get\}/);
  }
});
