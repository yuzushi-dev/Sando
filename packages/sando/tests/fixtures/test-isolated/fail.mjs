// Fixture for tests/test-isolated.test.mjs: a red test, so scripts/test-isolated.mjs must exit 1.
import assert from 'node:assert/strict';
import test from 'node:test';

test('fails on purpose', () => {
  assert.equal(1, 2);
});
