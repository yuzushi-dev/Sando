import fs from 'node:fs';
import path from 'node:path';
import { runIsolatedNodeTest } from '../packages/sando/scripts/isolated-node-test.mjs';

const root = path.resolve(import.meta.dirname, '..');
const directories = {
  package: ['packages/sando/tests'],
  bundles: ['tests/adapters/claude', 'adapters/codex/sando/tests'],
}[process.argv[2]];

if (!directories) throw new Error('usage: node scripts/test-suite.mjs package|bundles');

const files = directories.flatMap((directory) => fs.readdirSync(path.join(root, directory))
  .filter((file) => file.endsWith('.test.mjs'))
  .sort()
  .map((file) => path.join(root, directory, file)));
// Same sandbox as packages/sando/scripts/test-isolated.mjs: throwaway HOME, XDG_*, CODEX_HOME and
// TMPDIR, and no inherited CLAUDE_PROJECT_DIR or SANDO_* except explicit opt-ins.
runIsolatedNodeTest(files, {
  prefix: 'sando-test-xdg-',
  cwd: root,
  nodeArgs: ['--test-concurrency=1'],
  env: { DO_NOT_TRACK: '0' },
});
