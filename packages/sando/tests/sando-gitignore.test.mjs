import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ensureSandoGitignore, resetGitignoreCheckCache } from '../src/artifact-lifecycle.mjs';
import { persistHistoryArtifact } from '../src/history-archive.mjs';
import { storeArtifactInWorkspace } from '../src/artifact-store.mjs';

const BLOCK = '# Sando local state\n.sando/\n';

function project(gitignore) {
  resetGitignoreCheckCache();
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sando-gitignore-')));
  if (gitignore !== undefined) fs.writeFileSync(path.join(root, '.gitignore'), gitignore);
  return root;
}
const read = (root) => fs.readFileSync(path.join(root, '.gitignore'), 'utf8');

test('appends the block when .gitignore exists without the entry', () => {
  const root = project('node_modules/\n');
  ensureSandoGitignore(root);
  assert.equal(read(root), `node_modules/\n${BLOCK}`);
});

for (const form of ['.sando', '.sando/', '/.sando', '/.sando/', '.sando/*', '.sando/**', '  .sando/  ']) {
  test(`does not touch .gitignore that already has ${JSON.stringify(form)}`, () => {
    const root = project(`a\n${form}\n`);
    ensureSandoGitignore(root);
    assert.equal(read(root), `a\n${form}\n`);
  });
}

test('commented entries do not count as ignored', () => {
  const root = project('# .sando/\n');
  ensureSandoGitignore(root);
  assert.equal(read(root), `# .sando/\n${BLOCK}`);
});

test('a negation means the user wants it tracked: nothing is added', () => {
  for (const negation of ['!.sando', '!.sando/', '!/.sando/']) {
    const root = project(`${negation}\n`);
    ensureSandoGitignore(root);
    assert.equal(read(root), `${negation}\n`);
  }
});

test('a negation under .sando/ means the user manages it by hand: nothing is added', () => {
  for (const negation of ['!.sando/redaction.json', '!/.sando/redaction.json', '!.sando/*']) {
    const root = project(`.sando/sando/artifacts/\n${negation}\n`);
    ensureSandoGitignore(root);
    assert.equal(read(root), `.sando/sando/artifacts/\n${negation}\n`);
  }
});

for (const form of ['.sando/sando', '.sando/sando/', '/.sando/sando/']) {
  test(`does not touch .gitignore that already ignores the artifacts with ${JSON.stringify(form)}`, () => {
    const root = project(`${form}\n`);
    ensureSandoGitignore(root);
    assert.equal(read(root), `${form}\n`);
  });
}

test('unrelated look-alikes still get the block', () => {
  for (const other of ['!.sandox', '.sando/sandox', '!docs/.sando/x']) {
    const root = project(`${other}\n`);
    ensureSandoGitignore(root);
    assert.equal(read(root), `${other}\n${BLOCK}`);
  }
});

test('adds the missing newline first and never truncates (CRLF too)', () => {
  const root = project('dist');
  ensureSandoGitignore(root);
  assert.equal(read(root), `dist\n${BLOCK}`);
  const crlf = project('dist\r\n.sando/\r\n');
  ensureSandoGitignore(crlf);
  assert.equal(read(crlf), 'dist\r\n.sando/\r\n');
  const empty = project('');
  ensureSandoGitignore(empty);
  assert.equal(read(empty), BLOCK);
});

test('creates nothing when there is no .gitignore', () => {
  const root = project();
  ensureSandoGitignore(root);
  assert.equal(fs.existsSync(path.join(root, '.gitignore')), false);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('follows a symlink only when the target is inside the project', () => {
  const inside = project();
  fs.writeFileSync(path.join(inside, 'real.ignore'), 'x\n');
  fs.symlinkSync('real.ignore', path.join(inside, '.gitignore'));
  ensureSandoGitignore(inside);
  assert.equal(fs.readFileSync(path.join(inside, 'real.ignore'), 'utf8'), `x\n${BLOCK}`);
  assert.ok(fs.lstatSync(path.join(inside, '.gitignore')).isSymbolicLink());

  const outside = project();
  const elsewhere = project();
  fs.writeFileSync(path.join(elsewhere, 'ext.ignore'), 'x\n');
  fs.symlinkSync(path.join(elsewhere, 'ext.ignore'), path.join(outside, '.gitignore'));
  ensureSandoGitignore(outside);
  assert.equal(fs.readFileSync(path.join(elsewhere, 'ext.ignore'), 'utf8'), 'x\n');
});

test('a read-only .gitignore is left alone without throwing', { skip: process.getuid?.() === 0 }, () => {
  const root = project('x\n');
  fs.chmodSync(path.join(root, '.gitignore'), 0o444);
  assert.doesNotThrow(() => ensureSandoGitignore(root));
  assert.equal(read(root), 'x\n');
});

test('is idempotent and checks only once per root and process', () => {
  const root = project('x\n');
  ensureSandoGitignore(root);
  ensureSandoGitignore(root);
  assert.equal(read(root), `x\n${BLOCK}`);
  fs.writeFileSync(path.join(root, '.gitignore'), 'y\n');
  ensureSandoGitignore(root);
  assert.equal(read(root), 'y\n', 'cached: no second read');
  resetGitignoreCheckCache();
  ensureSandoGitignore(root);
  assert.equal(read(root), `y\n${BLOCK}`);
  resetGitignoreCheckCache();
  ensureSandoGitignore(root);
  assert.equal(read(root), `y\n${BLOCK}`);
});

function artifactFor(content) {
  const digest = createHash('sha256').update(content).digest('hex');
  return { content, sourceDigest: `sha256:${digest}`, digest: `sha256:${digest}`, ref: `sando:sha256:${digest}`, bytes: Buffer.byteLength(content) };
}

test('storeArtifactInWorkspace adds the line when it creates .sando, and creates no .gitignore otherwise', () => {
  const root = project('x\n');
  storeArtifactInWorkspace({ cwd: root, artifact: artifactFor('hello') });
  assert.equal(read(root), `x\n${BLOCK}`);
  const bare = project();
  storeArtifactInWorkspace({ cwd: bare, artifact: artifactFor('hello') });
  assert.equal(fs.existsSync(path.join(bare, '.gitignore')), false);
});

test('persistHistoryArtifact adds the line when it writes into an existing .sando', () => {
  const root = project('x\n');
  fs.mkdirSync(path.join(root, '.sando', 'sando', 'artifacts'), { recursive: true, mode: 0o700 });
  persistHistoryArtifact({ ...artifactFor('history'), root });
  assert.equal(read(root), `x\n${BLOCK}`);
});
