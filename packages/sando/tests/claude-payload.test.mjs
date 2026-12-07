import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const PAYLOAD = path.join(ROOT, 'adapters/claude/sando');

// The exact file set the installed Claude plugin may contain. Adding a file here is a deliberate
// act: the plugin is copied to every user's machine, so each entry has to be something a hook, the
// MCP server, the statusline or the user-facing consent flow actually loads.
const ALLOWED = [
  'LICENSE', 'SECURITY.md', '.mcp.json', '.claude-plugin/plugin.json',
  'bin/sando-statusline', 'statusline.mjs', 'mcp/server.mjs',
  'hooks/hooks.json', 'hooks/post-tool-use.mjs', 'hooks/provider-usage.mjs', 'hooks/register.mjs',
  'hooks/session-start.mjs', 'hooks/user-prompt-submit.mjs',
  ...[
    'adoption-cli', 'adoption', 'artifact-lifecycle', 'artifact-recovery', 'artifact-store', 'core', 'hook-cli', 'hook-entry',
    'mcp-entry', 'metrics', 'paired-accounting', 'pricing', 'provider-usage', 'redaction-config', 'redaction-profile',
    'responses-usage', 'result-disclosure', 'routing', 'session-start', 'slice', 'statusline', 'telemetry-cli',
    'telemetry-flush-entry', 'telemetry', 'user-prompt-submit', 'version',
  ].map((name) => `lib/${name}.mjs`),
].sort();

// Entrypoints loaded by hooks, MCP, statusline, or directly by users (SessionStart's consent
// message points users at lib/telemetry-cli.mjs). Including telemetry-cli here ensures its
// imports are verified as part of the payload graph.
const ENTRYPOINTS = [
  'hooks/post-tool-use.mjs', 'hooks/provider-usage.mjs', 'hooks/session-start.mjs', 'hooks/user-prompt-submit.mjs',
  'hooks/register.mjs', 'mcp/server.mjs', 'statusline.mjs', 'lib/telemetry-cli.mjs',
];

function listFiles(directory, base = directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    return entry.isDirectory() ? listFiles(full, base) : [path.relative(base, full).split(path.sep).join('/')];
  });
}

// Static imports, dynamic import(), and `new URL('./x.mjs', import.meta.url)` spawn targets.
function importGraph(entrypoints) {
  const seen = new Set();
  const queue = [...entrypoints];
  while (queue.length) {
    const relative = queue.pop();
    if (seen.has(relative)) continue;
    seen.add(relative);
    const source = fs.readFileSync(path.join(PAYLOAD, relative), 'utf8');
    for (const match of source.matchAll(/(?:from\s*|import\s*\(\s*|import\s+|new URL\(\s*)['"`](\.[^'"`]+)['"`]/g)) {
      queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(relative), match[1])));
    }
  }
  return seen;
}

test('the Claude payload contains exactly the allowlisted files', () => {
  assert.deepEqual(listFiles(PAYLOAD).sort(), ALLOWED);
});

test('every file the Claude entrypoints import is in the payload, and nothing else is dead weight', () => {
  const graph = importGraph(ENTRYPOINTS);
  for (const file of graph) assert.ok(fs.existsSync(path.join(PAYLOAD, file)), `${file} is imported but missing from the payload`);
  const libraries = ALLOWED.filter((file) => file.startsWith('lib/'));
  const dead = libraries.filter((file) => !graph.has(file));
  assert.deepEqual(dead, [], 'lib files nothing loads');
});

test('the Claude payload carries no tests, shims, pricing tables or nested marketplace', () => {
  const files = listFiles(PAYLOAD);
  assert.deepEqual(files.filter((file) => /(^|\/)tests?\/|\.test\.|^pricing\/|marketplace\.json$/.test(file)), []);
  assert.deepEqual(files.filter((file) => !file.includes('/') && /\.mjs$/.test(file) && file !== 'statusline.mjs'), []);
});
