// Runs the given test files through the shared sandbox in isolated-node-test.mjs.
import { runIsolatedNodeTest } from './isolated-node-test.mjs';

const files = process.argv.slice(2);
if (files.length === 0) throw new Error('usage: node scripts/test-isolated.mjs <test files...>');

runIsolatedNodeTest(files, { prefix: 'sando-package-test-' });
