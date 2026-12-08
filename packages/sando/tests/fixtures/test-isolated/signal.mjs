// Fixture for tests/test-isolated.test.mjs: SIGKILLs its `node --test` runner, so the isolation
// script must exit non-zero although no test reported a failure. Only acts under the test's flag.
import test from 'node:test';

test('kills the runner', () => {
  if (process.env.TEST_ISOLATED_KILL_RUNNER !== '1') return;
  process.kill(process.ppid, 'SIGKILL');
  process.exit(0);
});
