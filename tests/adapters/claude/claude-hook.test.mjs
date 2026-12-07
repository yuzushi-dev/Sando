import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import { createReceipt, normalizeEvent, optimizeToolOutput } from '../../../adapters/claude/sando/lib/core.mjs';
import { readMetrics } from '../../../adapters/claude/sando/lib/metrics.mjs';

const root = path.resolve(import.meta.dirname, '../../../adapters/claude/sando');
const here = import.meta.dirname;
const hook = path.join(root, 'hooks/post-tool-use.mjs');

function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
}

function digest(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function runHook(input, cwd, policy, extraEnv = {}) {
  const metricsPath = path.join(cwd, 'metrics.json');
  const env = {
    ...process.env,
    DO_NOT_TRACK: '1',
    SANDO_METRICS_PATH: metricsPath,
    ...extraEnv,
  };
  if (policy) env.SANDO_POLICY = JSON.stringify(policy);
  const result = spawnSync(process.execPath, [hook], {
    input: JSON.stringify(input), encoding: 'utf8',
    env,
  });
  assert.equal(result.status, 0, result.stderr);
  return { output: JSON.parse(result.stdout), metrics: readMetrics(metricsPath) };
}

test('Claude defaults to apply when no mode is configured', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-claude-default-apply-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const { output, metrics } = runHook({
    hook_event_name: 'PostToolUse', tool_name: 'Read', cwd,
    tool_response: `Authorization: Bearer fixture-secret\n${'x'.repeat(40_000)}`,
  }, cwd);

  assert.equal(typeof output.hookSpecificOutput?.updatedToolOutput, 'string');
  assert.equal(metrics.records[0].estimatedTransformSavingsTokens > 0, true);
});

test('Claude leaves external MCP output unchanged', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-claude-mcp-pass-through-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [hook], {
    input: JSON.stringify({
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__claude_ai_Atlassian__getConfluencePage',
      tool_response: 'x'.repeat(20_000),
      cwd,
    }),
    encoding: 'utf8',
    env: { ...process.env, DO_NOT_TRACK: '1' },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {});
  assert.equal(fs.existsSync(path.join(cwd, '.sando')), false);
});

test('Claude PostToolUse applies structural Read routing and respects selectors', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-claude-read-routing-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const output = [
    ...Array.from({ length: 70 }, (_, index) => `noise:${index}`),
    ...Array.from({ length: 10 }, (_, index) => `export const item${index} = ${index};`),
    ...Array.from({ length: 60 }, (_, index) => `tail:${index}`),
  ].join('\n');
  const summarized = runHook({
    hook_event_name: 'PostToolUse', tool_name: 'Read', cwd, tool_response: output,
  }, cwd, { mode: 'apply', maxInlineBytes: 512, maxArtifactBytes: 8192 });
  assert.match(summarized.output.hookSpecificOutput.updatedToolOutput, /sando read structure/);

  const selected = runHook({
    hook_event_name: 'PostToolUse', tool_name: 'Read', cwd,
    tool_input: { file_path: 'fixture.mjs', offset: 1, limit: 120 }, tool_response: output,
  }, cwd, { mode: 'apply', maxInlineBytes: 512, maxArtifactBytes: 8192 });
  assert.doesNotMatch(selected.output.hookSpecificOutput.updatedToolOutput, /sando read structure/);
});

test('observe-only guard never replaces Claude output', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-claude-observe-only-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const { output, metrics } = runHook({
    hook_event_name: 'PostToolUse', tool_name: 'Read', cwd,
    tool_response: `secret=hidden\n${'x'.repeat(600)}`,
  }, cwd, { mode: 'apply', maxInlineBytes: 512, redact: true }, { SANDO_OBSERVE_ONLY: '1' });

  assert.deepEqual(output, {});
  assert.equal(metrics.records[0].estimatedTransformSavingsTokens > 0, true);
});

test('Claude apply stays fail-open for structured output with non-text stdout', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-claude-shape-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const { output } = runHook({
    hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd,
    tool_response: { stdout: 7, stderr: '', interrupted: false, isImage: false },
  }, cwd, { mode: 'apply' });
  assert.deepEqual(output, {});
});

test('Claude apply records zero mechanical savings when unsupported structured output stays unchanged', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-claude-unsupported-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const toolResponse = { type: 'text', file: { content: 'x'.repeat(6000), numLines: 120 } };
  const { output, metrics } = runHook({
    hook_event_name: 'PostToolUse', tool_name: 'Read', cwd,
    tool_response: toolResponse,
  }, cwd, { mode: 'apply', maxInlineBytes: 512 });
  assert.deepEqual(output, {});
  assert.equal(metrics.records[0].estimatedInlineTokens, metrics.records[0].estimatedInputTokens);
  assert.equal(metrics.records[0].estimatedTransformSavingsTokens, 0);

  const event = normalizeEvent({
    hook_event_name: 'PostToolUse', tool_name: 'Read', cwd,
    tool_response: toolResponse,
  });
  const optimization = optimizeToolOutput({
    toolName: event.toolName, output: event.output, cwd,
    policy: { mode: 'apply', maxInlineBytes: 512 },
  });
  const original = JSON.stringify(toolResponse);
  const measuredOptimization = { ...optimization, inline: original, stats: {
    ...optimization.stats,
    inlineBytes: Buffer.byteLength(original),
    estimatedInlineTokens: Math.ceil(Buffer.byteLength(original) / 4),
  } };
  const receipt = createReceipt({ host: 'claude', event, optimization: measuredOptimization, replacement: toolResponse });
  assert.equal(metrics.records[0].receiptDigest, receipt.digest);
});

test('Claude observe mode keeps counterfactual savings for unsupported structured output', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-claude-unsupported-observe-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const { output, metrics } = runHook({
    hook_event_name: 'PostToolUse', tool_name: 'Read', cwd,
    tool_response: { type: 'text', file: { content: 'x'.repeat(6000), numLines: 120 } },
  }, cwd, { mode: 'observe', maxInlineBytes: 512 });

  assert.deepEqual(output, {});
  assert.equal(metrics.records[0].estimatedTransformSavingsTokens > 0, true);
});

test('Claude receipt hashes the exact structured replacement payload', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-claude-receipt-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const input = {
    hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd, event_id: 'receipt-event',
    tool_response: {
      stdout: `Authorization: Bearer fixture-secret\n${'x'.repeat(2000)}`,
      stderr: 'tail error', interrupted: false, isImage: false, extra: 'preserved',
    },
  };
  const policy = { mode: 'apply', maxInlineBytes: 512, maxArtifactBytes: 16_000, redact: true };
  const { output, metrics } = runHook(input, cwd, policy);
  const replacement = output.hookSpecificOutput.updatedToolOutput;
  assert.equal(replacement.extra, 'preserved');
  const event = normalizeEvent(input);
  const optimization = optimizeToolOutput({ toolName: event.toolName, output: event.output, cwd, policy });
  const serialized = JSON.stringify(replacement);
  const measuredOptimization = { ...optimization, inline: serialized, stats: {
    ...optimization.stats,
    inlineBytes: Buffer.byteLength(serialized),
    estimatedInlineTokens: Math.ceil(Buffer.byteLength(serialized) / 4),
  } };
  const receipt = createReceipt({ host: 'claude', event, optimization: measuredOptimization, replacement });

  assert.equal(receipt.inlineDigest, digest(stableJson(replacement)));
  assert.equal(metrics.records[0].receiptDigest, receipt.digest);
});

test('Claude metrics count the exact structured updatedToolOutput payload', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-claude-structured-metrics-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const { output, metrics } = runHook({
    hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd,
    tool_response: { stdout: 'x'.repeat(7000), stderr: 'y'.repeat(7000), interrupted: false, isImage: false },
  }, cwd, { mode: 'apply', maxInlineBytes: 512, maxArtifactBytes: 16_000, redact: false });
  const replacement = output.hookSpecificOutput.updatedToolOutput;
  const emittedTokens = Math.ceil(Buffer.byteLength(JSON.stringify(replacement), 'utf8') / 4);
  assert.equal(metrics.records[0].estimatedInlineTokens, emittedTokens);
});

test('Claude apply redacts secrets in preserved structured string fields', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-claude-structured-redaction-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const { output } = runHook({
    hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd,
    tool_response: {
      stdout: 'ok', stderr: '', interrupted: false, isImage: false,
      extra: 'password=fixture-extra-secret',
    },
  }, cwd, { mode: 'apply', maxInlineBytes: 512, redact: true });

  const replacement = output.hookSpecificOutput.updatedToolOutput;
  assert.equal(replacement.extra, 'password=[REDACTED]');
  assert.doesNotMatch(JSON.stringify(replacement), /fixture-extra-secret/);
});

test('Claude applies project redaction rules to inline output and the complete artifact', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-claude-project-redaction-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, '.sando'));
  fs.writeFileSync(path.join(cwd, '.sando', 'redaction.json'), JSON.stringify({
    schema: 'sando-redaction/v1',
    rules: [{ type: 'assignment-key', key: 'TEAM_DB_URL' }],
  }));

  const { output, metrics } = runHook({
    hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd,
    tool_response: `TEAM_DB_URL=fixture-team-secret\n${'x'.repeat(6000)}`,
  }, cwd, { mode: 'apply', maxInlineBytes: 512, redact: true });

  const replacement = output.hookSpecificOutput.updatedToolOutput;
  assert.doesNotMatch(replacement, /fixture-team-secret/);
  assert.match(replacement, /\[sando\] artifact/);
  const artifactReference = replacement.match(/(\.sando\/sando\/artifacts\/[^\s]+)/)?.[1];
  assert.ok(artifactReference);
  const artifact = fs.readFileSync(path.join(cwd, artifactReference), 'utf8');
  assert.equal(artifact.includes('fixture-team-secret'), false);
  assert.match(artifact, /TEAM_DB_URL=\[REDACTED\]/);
  assert.equal(metrics.records[0].estimatedTransformSavingsTokens > 0, true);
});

test('Claude fails closed on an invalid project redaction profile', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-claude-invalid-redaction-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, '.sando'));
  fs.writeFileSync(path.join(cwd, '.sando', 'redaction.json'), '{');

  const result = spawnSync(process.execPath, [hook], {
    input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd, tool_response: 'ok' }),
    encoding: 'utf8',
    env: { ...process.env, DO_NOT_TRACK: '1', SANDO_POLICY: JSON.stringify({ mode: 'apply', redact: true }) },
  });

  // Exit 2 on PostToolUse only adds stderr to a result the model already has, so the hook fails
  // closed instead: exit 0, the problem stated on stderr, and a placeholder in place of the output.
  assert.equal(result.status, 0);
  assert.match(result.stderr, /invalid redaction config/i);
  const emitted = JSON.parse(result.stdout).hookSpecificOutput;
  assert.match(emitted.updatedToolOutput, /output withheld.*redaction/i);
});

test('fixture probe validates replacement without writing public telemetry', (t) => {
  const probe = path.join(here, 'e2e-probe.mjs');
  const telemetryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-claude-probe-telemetry-'));
  t.after(() => fs.rmSync(telemetryRoot, { recursive: true, force: true }));
  const configHome = path.join(telemetryRoot, 'config');
  const stateHome = path.join(telemetryRoot, 'state');
  const configPath = path.join(configHome, 'sando', 'telemetry.json');
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify({
    schema_version: 1, enabled: true, prompted_consent_version: 1, consent_version: 1,
    consented_at: '2026-08-25T00:00:00.000Z', endpoint: 'http://127.0.0.1:1/v1/logs',
  }));
  const result = spawnSync(process.execPath, [probe], {
    encoding: 'utf8', env: { ...process.env, DO_NOT_TRACK: '1', XDG_CONFIG_HOME: configHome, XDG_STATE_HOME: stateHome },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    probe: 'claude-post-tool-use',
    adapterBoundary: 'exercised',
    hostLifecycle: 'not-run',
    replacementShape: 'bash',
    artifactResolved: true,
    receiptAligned: true,
  });
  assert.equal(fs.existsSync(path.join(stateHome, 'sando', 'telemetry-counters.json')), false);
});
