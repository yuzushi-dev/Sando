import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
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
  ...[
    'active-session', 'artifact-cli', 'artifact-lifecycle', 'artifact-recovery', 'artifact-store', 'artifacts',
    'core', 'coverage', 'enforcement', 'exec-capture',
    'hook-entry', 'mcp-delivery', 'mcp-entry', 'mcp-tools', 'metrics', 'paired-accounting', 'pricing',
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

function isInsidePayload(relative) {
  if (!relative || relative === '..' || relative.startsWith('../') || path.posix.isAbsolute(relative)) return false;
  const resolved = path.resolve(PAYLOAD, relative);
  return resolved === PAYLOAD || resolved.startsWith(`${PAYLOAD}${path.sep}`);
}

// Static imports, dynamic import(), and `new URL('./x.mjs', import.meta.url)` spawn targets.
function importGraph(entrypoints) {
  const seen = new Set();
  const queue = [...entrypoints];
  while (queue.length) {
    const relative = queue.pop();
    if (seen.has(relative)) continue;
    seen.add(relative);
    if (!isInsidePayload(relative)) continue;
    const full = path.join(PAYLOAD, relative);
    if (!fs.existsSync(full)) continue;
    const source = fs.readFileSync(full, 'utf8');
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
  for (const file of graph) {
    assert.ok(isInsidePayload(file), `${file} escapes the Codex payload root`);
    assert.ok(fs.existsSync(path.join(PAYLOAD, file)), `${file} is imported but missing from the payload`);
  }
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

test('copied Codex payload executes every hook, MCP server, and CLI entrypoint outside the repository', async (t) => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-codex-payload-smoke-'));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  const copied = path.join(sandbox, 'plugin');
  const workspace = path.join(sandbox, 'workspace');
  const home = path.join(sandbox, 'home');
  const configHome = path.join(sandbox, 'config');
  const stateHome = path.join(sandbox, 'state');
  const dataHome = path.join(sandbox, 'data');
  fs.cpSync(PAYLOAD, copied, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const sampleText = `needle-line\n${'padding-line-for-artifact\n'.repeat(120)}tail-line\n`;
  fs.writeFileSync(path.join(workspace, 'sample.txt'), sampleText);
  const transcriptPath = path.join(sandbox, 'transcript.jsonl');
  fs.writeFileSync(transcriptPath, `${JSON.stringify({
    type: 'event_msg', timestamp: '2026-08-24T10:00:00.000Z', payload: {
      type: 'token_count', info: { last_token_usage: {
        input_tokens: 90, cached_input_tokens: 30, output_tokens: 7, total_tokens: 97,
      } },
    },
  })}\n`);

  const env = {
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}`,
    HOME: home,
    XDG_CONFIG_HOME: configHome,
    XDG_STATE_HOME: stateHome,
    XDG_DATA_HOME: dataHome,
    DO_NOT_TRACK: '0',
    PLUGIN_ROOT: copied,
    SANDO_METRICS_PATH: path.join(stateHome, 'metrics.json'),
    SANDO_COVERAGE_PATH: path.join(stateHome, 'coverage.json'),
    SANDO_PROVIDER_USAGE_PATH: path.join(stateHome, 'provider-usage.json'),
    SANDO_ACTIVE_SESSION_PATH: path.join(stateHome, 'active-session.json'),
  };

  // 1. All 5 hooks invoked via the exact command strings from hooks.json with PLUGIN_ROOT substituted.
  const hooksConfig = JSON.parse(fs.readFileSync(path.join(copied, 'hooks/hooks.json'), 'utf8'));
  const hookCommand = (eventName) => {
    const command = hooksConfig.hooks[eventName]?.[0]?.hooks?.[0]?.command;
    assert.ok(command, `missing hooks.json command for ${eventName}`);
    return command.replaceAll('${PLUGIN_ROOT}', copied);
  };
  const hookPayloads = [
    ['SessionStart', { hook_event_name: 'SessionStart', source: 'startup', session_id: 'smoke-session', cwd: workspace }],
    ['UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', prompt: 'sando telemetry no', session_id: 'smoke-session', cwd: workspace }],
    ['PreToolUse', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'cat sample.txt' }, session_id: 'smoke-session', cwd: workspace }],
    ['PostToolUse', { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response: 'smoke-ok', session_id: 'smoke-session', cwd: workspace }],
    ['Stop', { hook_event_name: 'Stop', session_id: 'smoke-session', turn_id: 'turn-1', transcript_path: transcriptPath }],
  ];
  for (const [eventName, payload] of hookPayloads) {
    const result = spawnSync('sh', ['-c', hookCommand(eventName)], {
      cwd: workspace,
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env,
    });
    assert.equal(result.status, 0, `${eventName}: ${result.stderr}`);
    const parsed = JSON.parse(result.stdout);
    assert.equal(typeof parsed, 'object', eventName);
    if (eventName === 'SessionStart') {
      assert.equal(parsed.hookSpecificOutput?.hookEventName, 'SessionStart');
      assert.match(parsed.systemMessage ?? '', /sando telemetry yes/);
      assert.equal(fs.existsSync(path.join(configHome, 'sando', 'session-start.done')), true);
      assert.equal(fs.readFileSync(path.join(configHome, 'sando', 'consent-session'), 'utf8'), 'smoke-session');
    } else if (eventName === 'UserPromptSubmit') {
      assert.equal(parsed.systemMessage, 'Sando telemetry disabled.');
      assert.equal(fs.existsSync(path.join(configHome, 'sando', 'user-prompt-submit.done')), true);
      const telemetryConfig = JSON.parse(fs.readFileSync(path.join(configHome, 'sando', 'telemetry.json'), 'utf8'));
      assert.equal(telemetryConfig.consent_state, 'declined');
      assert.equal(telemetryConfig.enabled, false);
    } else if (eventName === 'PreToolUse') {
      assert.match(parsed.hookSpecificOutput?.updatedInput?.command ?? '', /bin\/sando.*read.*sample\.txt/);
    } else if (eventName === 'PostToolUse') {
      const { readMetrics } = await import(pathToFileURL(path.join(copied, 'lib/metrics.mjs')).href);
      const metricsState = readMetrics(env.SANDO_METRICS_PATH);
      assert.equal(metricsState.records.length, 1);
      assert.equal(metricsState.records[0].host, 'codex');
      assert.equal(metricsState.records[0].sessionId, 'smoke-session');
    } else if (eventName === 'Stop') {
      const usageState = JSON.parse(fs.readFileSync(env.SANDO_PROVIDER_USAGE_PATH, 'utf8'));
      assert.equal(usageState.records.length, 1);
      assert.equal(usageState.records[0].host, 'codex');
      assert.equal(usageState.records[0].sessionId, 'smoke-session');
      assert.equal(usageState.records[0].totalTokens, 97);
    }
  }

  // 2. MCP server initialize + tools/list + tools/call (sando_read) from copied payload.
  const server = spawn(process.execPath, [path.join(copied, 'mcp/server.mjs')], {
    cwd: copied,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => server.kill());
  let mcpBuffer = '';
  let mcpStderr = '';
  const mcpMessages = [];
  server.stdout.setEncoding('utf8');
  server.stderr.setEncoding('utf8');
  server.stdout.on('data', (chunk) => {
    mcpBuffer += chunk;
    let newline;
    while ((newline = mcpBuffer.indexOf('\n')) >= 0) {
      mcpMessages.push(JSON.parse(mcpBuffer.slice(0, newline)));
      mcpBuffer = mcpBuffer.slice(newline + 1);
    }
  });
  server.stderr.on('data', (chunk) => { mcpStderr += chunk; });
  server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } } })}\n`);
  server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
  server.stdin.write(`${JSON.stringify({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'sando_read', arguments: { path: 'sample.txt', cwd: workspace, policy: { maxInlineBytes: 1024, maxArtifactBytes: 16_384 } } },
  })}\n`);
  const deadline = Date.now() + 3_000;
  while (mcpMessages.length < 3 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(mcpMessages.length, 3, `MCP stderr: ${mcpStderr}`);
  assert.equal(mcpMessages[0].result.serverInfo.name, 'sando');
  assert.deepEqual(
    mcpMessages[1].result.tools.map((tool) => tool.name),
    ['prepare_tool_output', 'sando_read', 'sando_grep', 'sando_exec', 'sando_artifact_get'],
  );
  assert.equal(mcpMessages[2].id, 3);
  assert.equal(mcpMessages[2].error, undefined);
  assert.match(mcpMessages[2].result.structuredContent.inline, /needle-line/);
  assert.match(mcpMessages[2].result.structuredContent.artifact?.ref ?? '', /^sando:sha256:[a-f0-9]{16,64}$/);
  assert.equal(mcpMessages[2].result.structuredContent.disclosure.schema, 'sando-result-disclosure/v1');

  // 3. bin/sando exec, read, grep, artifact get from copied payload.
  const cliBin = path.join(copied, 'bin/sando');
  const cliEnv = {
    ...env,
    SANDO_POLICY: JSON.stringify({ mode: 'apply', maxInlineBytes: 1024, maxArtifactBytes: 16_384, redact: true }),
  };

  const execRes = spawnSync(cliBin, ['exec', '--', process.execPath, '-e', "process.stdout.write('smoke-exec-ok')"], {
    cwd: workspace, encoding: 'utf8', env: cliEnv,
  });
  assert.equal(execRes.status, 0, execRes.stderr);
  assert.match(execRes.stdout, /smoke-exec-ok/);

  const readRes = spawnSync(cliBin, ['read', '--', 'sample.txt'], {
    cwd: workspace, encoding: 'utf8', env: cliEnv,
  });
  assert.equal(readRes.status, 0, readRes.stderr);
  const ref = readRes.stdout.match(/sando:sha256:[a-f0-9]{16,64}/)?.[0];
  assert.ok(ref, `expected artifact ref in read stdout: ${readRes.stdout}`);

  const grepRes = spawnSync(cliBin, ['grep', '-F', '--', 'needle-line', 'sample.txt'], {
    cwd: workspace, encoding: 'utf8', env: cliEnv,
  });
  assert.equal(grepRes.status, 0, grepRes.stderr);
  assert.match(grepRes.stdout, /sample\.txt:1:needle-line/);

  const artifactRes = spawnSync(cliBin, ['artifact', 'get', '--root', workspace, '--ref', ref, '--json'], {
    cwd: workspace, encoding: 'utf8', env: cliEnv,
  });
  assert.equal(artifactRes.status, 0, artifactRes.stderr);
  assert.equal(JSON.parse(artifactRes.stdout).content, sampleText);

  // 4. telemetry-cli status and telemetry-flush-entry import from copied payload.
  const telemetryRes = spawnSync(process.execPath, [path.join(copied, 'lib/telemetry-cli.mjs'), 'status'], {
    cwd: workspace, encoding: 'utf8', env,
  });
  assert.equal(telemetryRes.status, 0, telemetryRes.stderr);

  const flushEntry = await import(pathToFileURL(path.join(copied, 'lib/telemetry-flush-entry.mjs')).href);
  assert.equal(typeof flushEntry.runTelemetryFlushEntry, 'function');
  const flushResult = await flushEntry.runTelemetryFlushEntry({
    argv: ['--queue', path.join(stateHome, 'sando', 'telemetry-queue.jsonl'), '--config', path.join(configHome, 'sando', 'telemetry.json')],
    env,
  });
  assert.deepEqual(flushResult, { sent: 0 });
});
