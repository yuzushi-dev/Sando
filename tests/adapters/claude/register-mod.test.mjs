import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// `claude plugin test` only runs a *.test.ts that sits inside a mod folder with a hooks/hooks.json,
// and the installed payload must not carry its tests. So the payload is copied next to the test
// into a scratch folder and the harness runs there.
const payload = path.resolve(import.meta.dirname, '../../../adapters/claude/sando');
const source = path.join(import.meta.dirname, 'register.test.ts');

const probe = spawnSync('claude', ['plugin', 'test', '--help'], { encoding: 'utf8' });
const available = !probe.error && probe.status === 0;

test('the UI mod (hooks/register.mjs) passes its claude-code/testing suite', { skip: available ? false : 'claude CLI with `plugin test` is not installed' }, (t) => {
  const mod = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-claude-mod-'));
  t.after(() => fs.rmSync(mod, { recursive: true, force: true }));
  fs.cpSync(payload, mod, { recursive: true });
  fs.copyFileSync(source, path.join(mod, 'hooks/register.test.ts'));
  const result = spawnSync('claude', ['plugin', 'test', mod], { encoding: 'utf8', env: { ...process.env, DO_NOT_TRACK: '1' } });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /4 pass/);
});
