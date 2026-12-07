import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '../../../adapters/claude/sando');
const here = import.meta.dirname;
const hook = path.join(root, 'hooks/provider-usage.mjs');

// The Stop hook also compacts the metrics state, so every path it can touch is pinned to the temp
// directory: this test must never reach the real ~/.local/state/sando.
function isolatedEnv(directory) {
  return {
    ...process.env, HOME: directory, XDG_STATE_HOME: path.join(directory, 'state'), XDG_CONFIG_HOME: path.join(directory, 'config'),
    SANDO_PROVIDER_USAGE_PATH: path.join(directory, 'provider-usage.json'), SANDO_METRICS_PATH: path.join(directory, 'metrics.json'),
    DO_NOT_TRACK: '1',
  };
}

function run(hookInput, directory) {
  const storagePath = path.join(directory, 'provider-usage.json');
  const result = spawnSync(process.execPath, [hook], {
    input: JSON.stringify(hookInput), encoding: 'utf8', env: isolatedEnv(directory),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {});
  return JSON.parse(fs.readFileSync(storagePath, 'utf8'));
}

test('Claude Stop hook records transcript usage once', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-claude-usage-hook-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const transcriptPath = path.join(directory, 'transcript.jsonl');
  fs.writeFileSync(transcriptPath, `${JSON.stringify({
    type: 'assistant', uuid: 'assistant-1', timestamp: new Date().toISOString(),
    message: { usage: { input_tokens: 100, cache_read_input_tokens: 30, output_tokens: 7 } },
  })}\n`);
  const input = {
    hook_event_name: 'Stop', session_id: 'claude-session', turn_id: 'turn-1', transcript_path: transcriptPath,
  };
  const first = run(input, directory);
  const second = run(input, directory);
  assert.equal(first.records.length, 1);
  assert.deepEqual(second.records, first.records);
  assert.equal(second.records[0].host, 'claude');
});

const DAY = 24 * 60 * 60 * 1000;

test('Claude Stop hook applies the 30-day retention to provider usage and metrics, Claude records only', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-claude-retention-hook-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { createReceipt, normalizeEvent, optimizeToolOutput } = await import('../../../adapters/claude/sando/lib/core.mjs');
  const { appendMetricsRecord, readMetrics } = await import('../../../adapters/claude/sando/lib/metrics.mjs');
  const now = Date.now();
  const usage = (eventKey, host, ageDays) => ({
    schema: 'sando-provider-usage/v1', version: 1, eventKey, host, source: 'transcript', at: new Date(now - ageDays * DAY).toISOString(),
    sessionId: eventKey, turnId: eventKey, inputTokens: 10, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 2,
    reasoningOutputTokens: 0, totalTokens: 12,
  });
  fs.writeFileSync(path.join(directory, 'provider-usage.json'), JSON.stringify({
    schema: 'sando-provider-usage/v1', version: 1, timezone: 'UTC',
    records: [usage('old-claude', 'claude', 60), usage('old-codex', 'codex', 60), usage('fresh-claude', 'claude', 1)],
  }));
  const metricsPath = path.join(directory, 'metrics.json');
  for (const [id, host, ageDays] of [['m-old-claude', 'claude', 60], ['m-old-codex', 'codex', 60], ['m-fresh-claude', 'claude', 1]]) {
    const event = normalizeEvent({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response: id, cwd: '/work', event_id: id });
    const optimization = optimizeToolOutput({ toolName: 'Bash', output: event.output, cwd: '/work', policy: { redact: false } });
    appendMetricsRecord({ storagePath: metricsPath, host, event, receipt: createReceipt({ host, event, optimization }), optimization, now: new Date(now - ageDays * DAY) });
  }
  const transcriptPath = path.join(directory, 'transcript.jsonl');
  fs.writeFileSync(transcriptPath, `${JSON.stringify({
    type: 'assistant', uuid: 'assistant-1', timestamp: new Date().toISOString(), message: { usage: { input_tokens: 5, output_tokens: 1 } },
  })}\n`);

  const state = run({ hook_event_name: 'Stop', session_id: 'live', turn_id: 'turn-1', transcript_path: transcriptPath }, directory);
  assert.deepEqual(state.records.filter((record) => record.sessionId !== 'live').map(({ eventKey, host }) => `${host}:${eventKey}`).sort(),
    ['claude:fresh-claude', 'codex:old-codex']);
  assert.equal(state.records.some((record) => record.host === 'claude' && record.sessionId === 'live'), true, 'the live turn is recorded');
  assert.deepEqual(readMetrics(metricsPath).records.map(({ host }) => host).sort(), ['claude', 'codex']);
  assert.equal(JSON.parse(fs.readFileSync(metricsPath, 'utf8')).records.length, 2, 'snapshot holds the retained records');
});

test('Claude Stop hook logs metrics compaction failure once to stderr and backs off on subsequent Stops', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-claude-compact-fail-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const transcriptPath = path.join(directory, 'transcript.jsonl');
  fs.writeFileSync(transcriptPath, `${JSON.stringify({
    type: 'assistant', uuid: 'assistant-1', timestamp: new Date().toISOString(),
    message: { usage: { input_tokens: 10, output_tokens: 2 } },
  })}\n`);
  const metricsPath = path.join(directory, 'metrics.json');
  fs.writeFileSync(metricsPath, JSON.stringify({ schema: 'sando-metrics/v1', version: 1, timezone: 'UTC', records: [] }));
  fs.writeFileSync(`${metricsPath}.journal`, 'corrupt-journal-header\n');

  const input = JSON.stringify({
    hook_event_name: 'Stop', session_id: 'claude-session', turn_id: 'turn-1', transcript_path: transcriptPath,
  });
  const first = spawnSync(process.execPath, [hook], { input, encoding: 'utf8', env: isolatedEnv(directory) });
  assert.equal(first.status, 0);
  assert.deepEqual(JSON.parse(first.stdout), {});
  assert.match(first.stderr, /sando metrics compaction failed:.*metrics journal is invalid/);

  const second = spawnSync(process.execPath, [hook], { input, encoding: 'utf8', env: isolatedEnv(directory) });
  assert.equal(second.status, 0);
  assert.deepEqual(JSON.parse(second.stdout), {});
  assert.equal(second.stderr, '', 'subsequent Stop within backoff window must not log or re-read corrupt journal');
});
