import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const PAYLOAD = path.join(ROOT, 'plugins/sando');

// The exact file set the installed Codex plugin may contain. Adding a file here is a deliberate
// act: the plugin is copied to every user's machine, so each entry has to be something a hook, the
// MCP server, the `bin/sando` command that PreToolUse rewrites shell commands to, or the consent
// flow actually loads.
const ALLOWED = [
  'LICENSE', 'SECURITY.md', '.mcp.json', '.codex-plugin/plugin.json', 'assets/sando-mark.png',
  'bin/sando', 'cli.mjs', 'mcp/server.mjs',
  'hooks/hooks.json', 'hooks/post-tool-use.mjs', 'hooks/pre-tool-use.mjs', 'hooks/provider-usage.mjs',
  'hooks/session-start.mjs', 'hooks/user-prompt-submit.mjs',
  'pricing/openai-gpt-6-luna-standard-2026-10-01.json', 'pricing/openai-gpt-6.1-sol-standard-2026-09-30.json',
  ...[
    'accounting-cli', 'active-session', 'artifact-cli', 'artifact-lifecycle', 'artifact-recovery', 'artifact-store', 'artifacts',
    'context-audit-cli', 'context-footprint', 'core', 'coverage', 'enforcement', 'exec-capture', 'gateway-gate-cli',
    'gateway-gate', 'hook-entry', 'mcp-delivery', 'mcp-entry', 'mcp-tools', 'metrics', 'paired-accounting', 'pricing',
    'provider-usage', 'redaction-config', 'redaction-profile', 'responses-usage', 'result-disclosure', 'routing',
    'session-start', 'slice', 'telemetry-cli', 'telemetry-flush-entry', 'telemetry', 'user-prompt-submit', 'version',
  ].map((name) => `lib/${name}.mjs`),
].sort();

// Entrypoints: every hooks.json command, the MCP server, bin/sando (the target of the PreToolUse
// rewrite), and lib/telemetry-cli.mjs (named in the SessionStart consent message).
// lib/telemetry-flush-entry.mjs is reached through a `new URL('./x.mjs', import.meta.url)` spawn.
const ENTRYPOINTS = [
  'hooks/post-tool-use.mjs', 'hooks/pre-tool-use.mjs', 'hooks/provider-usage.mjs', 'hooks/session-start.mjs',
  'hooks/user-prompt-submit.mjs', 'mcp/server.mjs', 'cli.mjs', 'lib/telemetry-cli.mjs',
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

test('the Codex payload contains exactly the allowlisted files', () => {
  assert.deepEqual(listFiles(PAYLOAD).sort(), ALLOWED);
});

test('every relative import resolves inside the Codex payload, and no lib file is dead weight', () => {
  const graph = importGraph(ENTRYPOINTS);
  for (const file of graph) assert.ok(fs.existsSync(path.join(PAYLOAD, file)), `${file} is imported but missing from the payload`);
  const dead = ALLOWED.filter((file) => file.startsWith('lib/') && !graph.has(file));
  assert.deepEqual(dead, [], 'lib files nothing loads');
});

test('hooks.json and .mcp.json reference only files that exist in the payload', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(PAYLOAD, 'hooks/hooks.json'), 'utf8'));
  const commands = Object.values(hooks.hooks).flat().flatMap((group) => group.hooks.map((hook) => hook.command));
  assert.equal(commands.length, 5, 'SessionStart, UserPromptSubmit, PreToolUse, PostToolUse and Stop hooks');
  const referenced = commands.flatMap((command) => [...command.matchAll(/\$\{PLUGIN_ROOT\}\/([\w./-]+)/g)].map((match) => match[1]));
  assert.equal(referenced.length, 5);
  for (const file of referenced) assert.ok(fs.existsSync(path.join(PAYLOAD, file)), `${file} is a hook command but missing`);
  const mcp = JSON.parse(fs.readFileSync(path.join(PAYLOAD, '.mcp.json'), 'utf8'));
  for (const server of Object.values(mcp.mcpServers)) {
    assert.ok(fs.existsSync(path.join(PAYLOAD, server.cwd ?? '.', ...server.args)), 'MCP server entry exists');
  }
});

test('the Codex manifest lists no screenshots and every asset it names exists', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PAYLOAD, '.codex-plugin/plugin.json'), 'utf8'));
  assert.equal(manifest.interface.screenshots, undefined);
  for (const key of ['composerIcon', 'logo']) {
    assert.ok(fs.existsSync(path.join(PAYLOAD, manifest.interface[key])), `${key} exists`);
  }
  assert.ok(fs.existsSync(path.join(PAYLOAD, manifest.mcpServers)), 'mcpServers file exists');
});

test('the Codex payload carries no tests, README, proxy, nested marketplace or codexignore', () => {
  const files = listFiles(PAYLOAD);
  assert.deepEqual(files.filter((file) => /(^|\/)tests?\/|\.test\.|README|proxy|marketplace\.json$|\.codexignore$|screenshot/.test(file)), []);
  assert.deepEqual(files.filter((file) => !file.includes('/') && /\.mjs$/.test(file) && file !== 'cli.mjs'), []);
});
