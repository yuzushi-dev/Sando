import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('standalone proxy rejects a relative archive root before listening', async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../proxy.mjs', import.meta.url))], {
    env: {
      PATH: process.env.PATH,
      SANDO_UPSTREAM_URL: 'http://127.0.0.1:1',
      SANDO_PROXY_TRANSFORM: '1',
      SANDO_HISTORY_ARCHIVE_ROOT: 'relative-archive',
      SANDO_CONTEXT_POLICY: JSON.stringify({ strategies: { recoverableArchive: true } }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; child.kill('SIGTERM'); });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  }).finally(() => clearTimeout(timer));
  assert.equal(stdout, '', 'unsafe archive configuration must not start the listener');
  assert.equal(code, 2);
  assert.match(stderr, /archive.*(?:absolute|invalid)|absolute.*archive/i);
});

test('bin/sando-proxy delegates to packages/sando/proxy.mjs', () => {
  const launcher = fileURLToPath(new URL('../bin/sando-proxy', import.meta.url));
  const help = spawnSync(launcher, ['--help'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH },
  });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Sando provider proxy/);
  assert.match(help.stdout, /SANDO_UPSTREAM_URL/);
  assert.match(help.stdout, /SANDO_TYPESAFE_SHADOW/);

  const missing = spawnSync(launcher, [], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, SANDO_UPSTREAM_URL: '' },
  });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /SANDO_UPSTREAM_URL/);
});
