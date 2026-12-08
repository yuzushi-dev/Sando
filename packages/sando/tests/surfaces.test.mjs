import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';

import { validateJsonSchema } from '../src/lazy-mcp-gateway.mjs';

const root = path.resolve(import.meta.dirname, '../../..');

function isolatedEnv(t, extra = {}) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-surfaces-env-'));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  const home = path.join(sandbox, 'home');
  const configHome = path.join(sandbox, 'config');
  const stateHome = path.join(sandbox, 'state');
  const dataHome = path.join(sandbox, 'data');
  const cacheHome = path.join(sandbox, 'cache');
  fs.mkdirSync(home, { recursive: true });
  return {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: configHome,
    XDG_STATE_HOME: stateHome,
    XDG_DATA_HOME: dataHome,
    XDG_CACHE_HOME: cacheHome,
    DO_NOT_TRACK: '1',
    SANDO_METRICS_PATH: path.join(stateHome, 'metrics.json'),
    SANDO_COVERAGE_PATH: path.join(stateHome, 'coverage.json'),
    SANDO_PROVIDER_USAGE_PATH: path.join(stateHome, 'provider-usage.json'),
    SANDO_ACTIVE_SESSION_PATH: path.join(stateHome, 'active-session.json'),
    ...extra,
  };
}

test('Sando surfaces use the renamed package and plugin paths', () => {
  const packageJson = json('packages/sando/package.json');
  assert.equal(packageJson.name, 'sandoichi');
  assert.ok(fs.existsSync(path.join(root, 'plugins/sando/.codex-plugin/plugin.json')));
  assert.ok(fs.existsSync(path.join(root, 'adapters/claude/sando/.claude-plugin/plugin.json')));
  assert.ok(fs.existsSync(path.join(root, 'adapters/codex/sando/.mcp.json')));
});

test('repository test scripts run inside isolated XDG homes', () => {
  const rootPackage = json('package.json');
  const packagePackage = json('packages/sando/package.json');
  assert.equal(rootPackage.scripts['test:package'], 'node scripts/test-suite.mjs package');
  assert.equal(rootPackage.scripts['test:bundles'], 'node scripts/test-suite.mjs bundles');
  assert.equal(packagePackage.scripts.test, 'node scripts/test-isolated.mjs tests/*.test.mjs');
  const isolated = fs.readFileSync(path.join(root, 'packages/sando/scripts/isolated-node-test.mjs'), 'utf8');
  for (const name of ['HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'CODEX_HOME', 'TMPDIR']) {
    assert.match(isolated, new RegExp(`\\b${name}: dirs\\.`), name);
  }
  const suite = fs.readFileSync(path.join(root, 'scripts/test-suite.mjs'), 'utf8');
  assert.match(suite, /DO_NOT_TRACK: '0'/);
  assert.match(suite, /nodeArgs: \['--test-concurrency=1'\]/);
  assert.match(suite, /\bcwd: root\b/);
  assert.match(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), /!scripts\/test-suite\.mjs/);
});

function json(file) {
  return JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
}

test('copied bundles run without the repository package source', (t) => {
  const cache = fs.mkdtempSync('/tmp/sando-cache-');
  t.after(() => fs.rmSync(cache, { recursive: true, force: true }));
  for (const [name, hookRelative] of [
    ['plugin', 'hooks/post-tool-use.mjs'],
    ['claude', 'hooks/post-tool-use.mjs'],
    ['codex', 'hooks/post-tool-use.mjs'],
  ]) {
    const source = path.join(root, name === 'plugin' ? 'plugins/sando' : `adapters/${name}/sando`);
    const destination = path.join(cache, name);
    fs.cpSync(source, destination, { recursive: true });
    const hook = path.join(destination, hookRelative);
    const result = spawnSync(process.execPath, [hook], {
      input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_response: 'cache-ok', cwd: destination }),
      encoding: 'utf8',
      env: isolatedEnv(t, {
        SANDO_MODE: name === 'claude' ? 'apply' : 'observe',
        SANDO_METRICS_PATH: path.join(cache, `${name}.metrics.json`),
      }),
    });
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    const output = JSON.parse(result.stdout);
    // Claude in apply mode leaves output it has nothing to compress or redact untouched.
    assert.deepEqual(output, {});
    assert.ok(fs.existsSync(path.join(cache, `${name}.metrics.json`)));
  }
});

test('copied Claude bundle rewrites over-cap Bash output and writes an artifact without repository source', (t) => {
  const cache = fs.mkdtempSync('/tmp/sando-claude-bundle-');
  t.after(() => fs.rmSync(cache, { recursive: true, force: true }));
  const destination = path.join(cache, 'claude');
  const workspace = path.join(cache, 'work');
  fs.cpSync(path.join(root, 'adapters/claude/sando'), destination, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  const large = Array.from({ length: 5000 }, (_, index) => `line-${index + 1}`).join('\n');
  assert.ok(Buffer.byteLength(large) > 16 * 1024);
  const result = spawnSync(process.execPath, [path.join(destination, 'hooks/post-tool-use.mjs')], {
    input: JSON.stringify({
      hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'seq 1 5000' },
      tool_response: { stdout: large, stderr: '', interrupted: false, isImage: false }, cwd: workspace,
    }),
    encoding: 'utf8',
    env: isolatedEnv(t, {
      HOME: cache, XDG_STATE_HOME: path.join(cache, 'state'), XDG_CONFIG_HOME: path.join(cache, 'config'),
      CLAUDE_PROJECT_DIR: workspace, SANDO_METRICS_PATH: path.join(cache, 'claude.metrics.json'),
    }),
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.hookSpecificOutput.hookEventName, 'PostToolUse');
  const delivered = output.hookSpecificOutput.updatedToolOutput;
  assert.ok(Buffer.byteLength(delivered.stdout) <= 16 * 1024);
  assert.match(delivered.stdout, /recover: sando_artifact_get ref=sando:sha256:/);
  const artifactDir = path.join(workspace, '.sando/sando/artifacts');
  const files = fs.readdirSync(artifactDir);
  assert.equal(files.length, 1);
  assert.equal(fs.readFileSync(path.join(artifactDir, files[0]), 'utf8'), large);
});

test('copied bundles expose a standalone JSON metrics report launcher', (t) => {
  const cache = fs.mkdtempSync('/tmp/sando-report-cache-');
  t.after(() => fs.rmSync(cache, { recursive: true, force: true }));
  // The Claude plugin and the Codex plugin payload ship no metrics.mjs launcher; only the full Codex adapter does.
  for (const [name, hookRelative] of [
    ['codex', 'hooks/post-tool-use.mjs'],
  ]) {
    const source = path.join(root, `adapters/${name}/sando`);
    const destination = path.join(cache, name);
    fs.cpSync(source, destination, { recursive: true });
    const storagePath = path.join(cache, `${name}.json`);
    const event = {
      hook_event_name: 'PostToolUse', tool_name: 'Read', tool_response: 'reportable',
      cwd: destination, event_id: `${name}-event`, session_id: `${name}-session`,
    };
    const hookEnv = isolatedEnv(t, { SANDO_MODE: 'observe', SANDO_METRICS_PATH: storagePath });
    const hook = spawnSync(process.execPath, [path.join(destination, hookRelative)], {
      input: JSON.stringify(event), encoding: 'utf8',
      env: hookEnv,
    });
    assert.equal(hook.status, 0, `${name}: ${hook.stderr}`);
    const report = spawnSync(process.execPath, [path.join(destination, 'metrics.mjs'), '--json', '--path', storagePath], {
      encoding: 'utf8', env: hookEnv,
    });
    assert.equal(report.status, 0, `${name}: ${report.stderr}`);
    const json = JSON.parse(report.stdout);
    assert.equal(json.schema, 'sando-report/v1');
    assert.equal(json.cumulative.eventCount, 1);
    assert.equal(json.currentSession.id, `${name}-session`);
  }
});

test('Codex and Claude manifests keep hooks in companion files', () => {
  const codex = json('plugins/sando/.codex-plugin/plugin.json');
  assert.equal(codex.name, 'sando');
  assert.equal(Object.hasOwn(codex, 'hooks'), false);
  assert.equal(codex.mcpServers, './.mcp.json');
  const claude = json('adapters/claude/sando/.claude-plugin/plugin.json');
  assert.equal(claude.name, 'sando');
  for (const file of [
    'plugins/sando/hooks/hooks.json',
    'adapters/claude/sando/hooks/hooks.json',
    'adapters/codex/sando/hooks/hooks.json',
  ]) {
    assert.ok(json(file).hooks.PostToolUse.length > 0);
    assert.ok(json(file).hooks.SessionStart?.length > 0);
  }
});

test('Codex MCP config resolves its server from the installed plugin root', () => {
  const config = json('plugins/sando/.mcp.json');
  const server = config.mcpServers.sando;
  assert.deepEqual(server.args, ['mcp/server.mjs']);
  assert.equal(server.cwd, '.');
  assert.ok(fs.existsSync(path.resolve(root, 'plugins/sando', server.cwd, server.args[0])));
});

test('public adapter and plugin text uses neutral branding', () => {
  for (const file of [
    'plugins/sando/.codex-plugin/plugin.json',
    'adapters/claude/sando/.claude-plugin/plugin.json',
  ]) {
    const content = fs.readFileSync(path.join(root, file), 'utf8');
    assert.match(content, /Sando|sando/);
  }
});

test('production routing does not import or invoke evidence-based adaptive backoff', () => {
  const enforcement = fs.readFileSync(path.join(root, 'plugins/sando/lib/enforcement.mjs'), 'utf8');
  assert.doesNotMatch(enforcement, /decideAdaptiveRouting|readProviderUsage/);
  const pluginManifest = json('plugins/sando/.codex-plugin/plugin.json');
  assert.doesNotMatch(JSON.stringify(pluginManifest), /adaptive backoff|automatic backoff/i);
});

test('PostToolUse negative probes do not write public telemetry', (t) => {
  const hook = path.join(root, 'plugins/sando/hooks/post-tool-use.mjs');
  const telemetryRoot = fs.mkdtempSync('/tmp/sando-test-telemetry-');
  t.after(() => fs.rmSync(telemetryRoot, { recursive: true, force: true }));
  const configHome = path.join(telemetryRoot, 'config');
  const stateHome = path.join(telemetryRoot, 'state');
  const configPath = path.join(configHome, 'sando', 'telemetry.json');
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify({
    schema_version: 1, enabled: true, prompted_consent_version: 1, consent_version: 1,
    consented_at: '2026-08-25T00:00:00.000Z', endpoint: 'http://127.0.0.1:1/v1/logs',
  }));
  const env = isolatedEnv(t, { XDG_CONFIG_HOME: configHome, XDG_STATE_HOME: stateHome });
  const valid = spawnSync(process.execPath, [hook], {
    input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_response: 'ok', cwd: root }),
    encoding: 'utf8', env: { ...env, SANDO_MODE: 'observe' },
  });
  assert.equal(valid.status, 0, valid.stderr);
  assert.deepEqual(JSON.parse(valid.stdout), {});

  const malformed = spawnSync(process.execPath, [hook], { input: '{', encoding: 'utf8', env });
  assert.equal(malformed.status, 0);
  assert.deepEqual(JSON.parse(malformed.stdout), {});

  const invalidPolicy = spawnSync(process.execPath, [hook], {
    input: '{}', encoding: 'utf8', env: { ...env, SANDO_POLICY: '{"mode":"unsafe"}' },
  });
  assert.equal(invalidPolicy.status, 2);
  assert.equal(fs.existsSync(path.join(stateHome, 'sando', 'telemetry-counters.json')), false);
});

test('Claude apply bounds output when the artifact is over the admission limit', (t) => {
  const cwd = fs.mkdtempSync('/tmp/sando-claude-');
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const hook = path.join(root, 'adapters/claude/sando/hooks/post-tool-use.mjs');
  const result = spawnSync(process.execPath, [hook], {
    input: JSON.stringify({
      hook_event_name: 'PostToolUse', tool_name: 'Read', tool_response: 'secret=hidden\n' + 'x'.repeat(600), cwd,
    }),
    encoding: 'utf8',
    env: isolatedEnv(t, {
      SANDO_POLICY: JSON.stringify({ mode: 'apply', maxInlineBytes: 256, maxArtifactBytes: 320, redact: true }),
    }),
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.hookSpecificOutput.hookEventName, 'PostToolUse');
  const updated = output.hookSpecificOutput.updatedToolOutput;
  assert.ok(Buffer.byteLength(updated) <= 256);
  assert.equal(updated.includes('hidden'), false);
  assert.doesNotMatch(updated, /\.sando\/sando\/artifacts\/[^\s]+\.txt/);
});

test('Claude apply preserves the shape of oversized Bash output', (t) => {
  const cwd = fs.mkdtempSync('/tmp/sando-claude-bash-');
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const hook = path.join(root, 'adapters/claude/sando/hooks/post-tool-use.mjs');
  const result = spawnSync(process.execPath, [hook], {
    input: JSON.stringify({
      hook_event_name: 'PostToolUse', tool_name: 'Bash',
      tool_response: { stdout: 'secret=hidden\n' + 'x'.repeat(600), stderr: '', interrupted: false, isImage: false }, cwd,
    }),
    encoding: 'utf8',
    env: isolatedEnv(t, { SANDO_POLICY: JSON.stringify({ mode: 'apply', maxInlineBytes: 256, maxArtifactBytes: 320, redact: true }) }),
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout).hookSpecificOutput.updatedToolOutput;
  assert.equal(typeof output, 'object');
  assert.equal(typeof output.stdout, 'string');
  assert.equal(output.stderr, '');
  assert.equal(output.isImage, false);
  assert.equal(output.stdout.includes('hidden'), false);
});

test('Codex fallback emits feedback and continue false, never a transparent rewrite', (t) => {
  const hook = path.join(root, 'adapters/codex/sando/hooks/post-tool-use.mjs');
  const result = spawnSync(process.execPath, [hook], {
    input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_response: 'codex fallback', cwd: root }),
    encoding: 'utf8',
    env: isolatedEnv(t, {
      SANDO_POLICY: JSON.stringify({ mode: 'apply' }),
      SANDO_CODEX_FALLBACK: 'feedback',
    }),
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.continue, false);
  assert.match(output.stopReason, /fallback/i);
  assert.match(output.systemMessage, /not rewritten/i);
  assert.equal(Object.hasOwn(output, 'updatedToolOutput'), false);
});

test('MCP server exposes bounded read, grep, and sandboxed exec tools', async (t) => {
  const server = spawn(process.execPath, [path.join(root, 'plugins/sando/mcp/server.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: isolatedEnv(t),
  });
  t.after(() => server.kill());
  let buffer = '';
  const messages = [];
  server.stdout.setEncoding('utf8');
  server.stdout.on('data', (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      messages.push(JSON.parse(buffer.slice(0, newline)));
      buffer = buffer.slice(newline + 1);
    }
  });
  const request = (message) => server.stdin.write(`${JSON.stringify(message)}\n`);
  request({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
  request({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  request({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'prepare_tool_output', arguments: { toolName: 'Read', output: 'ok', cwd: root } } });
  request({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'sando_read', arguments: { path: 'packages/sando/package.json', cwd: root } } });
  request({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'sando_grep', arguments: { pattern: 'sando', path: 'packages/sando/package.json', cwd: root } } });

  const deadline = Date.now() + 2_000;
  while (messages.length < 5 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(messages.length, 5);
  assert.equal(messages[0].result.serverInfo.name, 'sando');
  const tools = messages[1].result.tools;
  assert.deepEqual(tools.map((tool) => tool.name), ['prepare_tool_output', 'sando_read', 'sando_grep', 'sando_exec', 'sando_artifact_get']);
  assert.ok(tools.slice(0, 3).every((tool) => tool.annotations.readOnlyHint));
  assert.equal(tools[3].name, 'sando_exec');
  assert.equal(tools[3].annotations.readOnlyHint, false);
  assert.equal(tools[4].annotations.readOnlyHint, true);
  const artifactSchema = tools[4].inputSchema;
  assert.equal(artifactSchema.properties.maxBytes.maximum, 1_048_576);
  // The oneOf/examples block duplicated a check recoverArtifactContent already makes
  // ('artifact range is ambiguous') and cost more prompt than the rest of the catalog.
  assert.equal(artifactSchema.oneOf, undefined);
  assert.equal(artifactSchema.examples, undefined);
  // Regression guard at the achieved size (1,169 B, down from ~1,750). The
  // structural assertions above are the meaningful ones; this only catches regrowth.
  assert.ok(
    Buffer.byteLength(JSON.stringify(tools[4])) < 1_250,
    `artifact tool definition is ${Buffer.byteLength(JSON.stringify(tools[4]))} bytes`,
  );
  assert.match(tools[4].description, /copy artifact\.handle exactly/i);
  assert.match(tools[4].description, /this MCP session/i);
  const sampleRef = 'sando:sha256:0123456789abcdef';
  assert.equal(validateJsonSchema(artifactSchema, { ref: sampleRef }).valid, true);
  // Range exclusivity is deliberately no longer a schema constraint: the 3-branch
  // oneOf that expressed it cost more prompt than the rest of the catalog, and
  // recoverArtifactContent already rejects mixed ranges at runtime with
  // 'artifact range is ambiguous' (covered in result-disclosure.test.mjs).
  // The schema now accepts the shape; the handler is the enforcement point.
  assert.equal(validateJsonSchema(artifactSchema, { ref: sampleRef, startByte: 0, endByte: 2, startLine: 1 }).valid, true);
  assert.equal(validateJsonSchema(artifactSchema, { ref: sampleRef, maxBytes: 0 }).valid, false);
  assert.equal(validateJsonSchema(artifactSchema, { ref: '/tmp/.sando/sando/artifacts/file.txt' }).valid, false);
  assert.equal(messages[2].result.structuredContent.inline, 'ok');
  assert.match(messages[3].result.structuredContent.inline, /\"name\"/);
  assert.match(messages[4].result.structuredContent.inline, /package\.json:/);
});
