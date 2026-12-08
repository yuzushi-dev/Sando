import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

import { persistArtifact } from '../lib/artifacts.mjs';

// The Codex adapter keeps three hand-written .sando writers next to the synced modules. Run each
// real writer and check that it adds `.sando/` to an existing .gitignore.
const LIB = path.resolve(import.meta.dirname, '../lib');
const BLOCK = '# Sando local state\n.sando/\n';

function project(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sando-codex-gitignore-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\n');
  return root;
}

const gitignore = (root) => fs.readFileSync(path.join(root, '.gitignore'), 'utf8');

test('adapter persistArtifact adds .sando/ to the existing .gitignore', (t) => {
  const root = project(t);
  const content = 'stored output';
  const digest = createHash('sha256').update(content).digest('hex');
  persistArtifact(root, { content, sourceDigest: `sha256:${digest}`, ref: `sando:sha256:${digest}`, bytes: content.length });
  assert.equal(gitignore(root), `node_modules/\n${BLOCK}`);
});

for (const module of ['hook-cli.mjs', 'hook-entry.mjs']) {
  test(`adapter ${module} artifact writer adds .sando/ to the existing .gitignore`, (t) => {
    const root = project(t);
    const runner = path.join(root, 'run-hook.mjs');
    fs.writeFileSync(runner, `const { runHookCli } = await import(${JSON.stringify(pathToFileURL(path.join(LIB, module)).href)});
runHookCli({ host: 'claude' });
`);
    const result = spawnSync(process.execPath, [runner], {
      cwd: root,
      encoding: 'utf8',
      input: JSON.stringify({
        hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd: root,
        tool_response: Array.from({ length: 4000 }, (_, index) => `line ${index} ${'x'.repeat(40)}`).join('\n'),
      }),
      env: {
        PATH: process.env.PATH,
        HOME: path.join(root, 'home'),
        XDG_CONFIG_HOME: path.join(root, 'config'),
        XDG_STATE_HOME: path.join(root, 'state'),
        XDG_DATA_HOME: path.join(root, 'data'),
        CODEX_HOME: path.join(root, 'codex'),
        DO_NOT_TRACK: '1',
        SANDO_METRICS_PATH: path.join(root, 'state', 'metrics.json'),
        SANDO_MODE: 'apply',
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\.sando\/sando\/artifacts\//u);
    assert.equal(gitignore(root), `node_modules/\n${BLOCK}`);
  });
}
