import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createReceipt, normalizeEvent, optimizeToolOutput } from '../src/core.mjs';
import { readStatusSnapshot } from '../src/statusline.mjs';
import { appendMetricsRecord, compactMetrics, readMetrics, retentionFromEnv } from '../src/metrics.mjs';
import { appendProviderUsage, collectProviderUsage, readProviderUsage } from '../src/provider-usage.mjs';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-07T12:00:00.000Z');
const daysAgo = (days) => new Date(NOW.getTime() - days * DAY);

function directory(t) {
  const value = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-claude-profile-'));
  t.after(() => fs.rmSync(value, { recursive: true, force: true }));
  return value;
}

// ---- optimizer: the Claude options are opt-in, the defaults are unchanged -------------------------

const wide = `${Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n')}\n${'w'.repeat(1500)}\n`;
const repeated = `${Array.from({ length: 300 }, () => 'same repeated line').join('\n')}\n`;
const optimize = (output, extra = {}, policy = {}) => optimizeToolOutput({
  toolName: 'Bash', toolInput: { command: 'seq 1 9' }, output, cwd: '/work', policy, redactionProfile: undefined, ...extra,
});

test('default optimizer still routes an over-wide line to an artifact below the cap (Codex, proxy)', () => {
  const result = optimize(wide, {}, { redact: false });
  assert.ok(result.artifact, 'long-line rule applies by default');
});

test('compressOnlyOverCap leaves an over-wide line alone below the cap and cuts it above', () => {
  const below = optimize(wide, { compressOnlyOverCap: true }, { redact: false });
  assert.equal(below.artifact, undefined);
  assert.equal(below.inline, wide);
  const above = optimize(`${wide}${'z'.repeat(5000)}\n`, { compressOnlyOverCap: true }, { redact: false, maxInlineBytes: 2048 });
  assert.ok(above.artifact);
  assert.ok(Buffer.byteLength(above.inline) <= 2048);
});

test('repeated-line collapsing is a compression step: default always, compressOnlyOverCap only above the cap', () => {
  assert.match(optimize(repeated, {}, { redact: false }).inline, /\[sando repeated x300\]/);
  assert.doesNotMatch(optimize(repeated, { compressOnlyOverCap: true }, { redact: false, maxInlineBytes: 16384 }).inline, /sando repeated/);
  const over = optimize(repeated, { compressOnlyOverCap: true }, { redact: false, maxInlineBytes: 1024 });
  assert.match(over.inline, /\[sando repeated x300\]/);
});

test('inlineDefaultBytes raises the default cap but keeps source at 32 KiB and an explicit cap in charge', () => {
  const process = 'row\n'.repeat(5000); // 20 KB
  const policy = { maxInlineBytes: 16384, redact: false };
  assert.equal(optimize(process, { inlineDefaultBytes: 16384 }, policy).deliveryBudget, 16384);
  const source = optimizeToolOutput({
    toolName: 'Bash', toolInput: { command: 'cat src/main.js' }, output: `${'const a = 1;\n'.repeat(1800)}`, cwd: '/work',
    policy, inlineDefaultBytes: 16384,
  });
  assert.equal(source.deliveryBudget, 32 * 1024, 'a cat of source keeps its 32 KiB class limit');
  const explicit = optimize(process, { inlineDefaultBytes: 16384 }, { maxInlineBytes: 2048, redact: false });
  assert.equal(explicit.deliveryBudget, 2048);
});

// ---- retention -------------------------------------------------------------------------------------

function metricsRecord(storagePath, { host = 'claude', id, at, sessionId = 's' }) {
  const event = normalizeEvent({
    hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response: `output ${id}\n${'padding line\n'.repeat(600)}`, cwd: '/work', event_id: id, session_id: sessionId,
  });
  const optimization = optimizeToolOutput({ toolName: 'Bash', output: event.output, cwd: '/work', policy: { redact: false } });
  const receipt = createReceipt({ host, event, optimization });
  appendMetricsRecord({ storagePath, host, event, receipt, optimization, now: at });
}

test('retentionFromEnv defaults to 30 days, honors SANDO_RETENTION_DAYS and ignores nonsense', () => {
  assert.deepEqual(retentionFromEnv({}, 'claude'), { maxAgeMs: 30 * DAY, host: 'claude' });
  assert.equal(retentionFromEnv({ SANDO_RETENTION_DAYS: '7' }, 'claude').maxAgeMs, 7 * DAY);
  for (const bad of ['0', '-3', 'abc', '99999', '1.5', '']) assert.equal(retentionFromEnv({ SANDO_RETENTION_DAYS: bad }, 'claude').maxAgeMs, 30 * DAY, bad);
});

test('appending never prunes: only compactMetrics does, and only for the retained host', (t) => {
  const storagePath = path.join(directory(t), 'metrics.json');
  metricsRecord(storagePath, { id: 'old-claude', at: daysAgo(90) });
  metricsRecord(storagePath, { id: 'old-codex', host: 'codex', at: daysAgo(90) });
  metricsRecord(storagePath, { id: 'recent-claude', at: daysAgo(2) });
  assert.equal(readMetrics(storagePath).records.length, 3);

  const dropped = compactMetrics({ storagePath, retention: retentionFromEnv({}, 'claude'), now: NOW });
  assert.equal(dropped, 1);
  const kept = readMetrics(storagePath).records;
  assert.deepEqual(kept.map(({ host, at }) => [host, at.slice(0, 10)]).sort(), [['claude', '2026-12-05'], ['codex', '2026-09-08']]);
  // The journal is folded into the snapshot and restarted; the snapshot keeps its readable shape.
  const snapshot = JSON.parse(fs.readFileSync(storagePath, 'utf8'));
  assert.equal(snapshot.records.length, 2);
  assert.equal(fs.readFileSync(`${storagePath}.journal`, 'utf8').trimEnd().split('\n').length, 1);
  assert.match(snapshot.prunedAt, /^2026-12-07T/);
});

test('compaction runs at most once a day and appends after it still land', (t) => {
  const storagePath = path.join(directory(t), 'metrics.json');
  const retention = retentionFromEnv({}, 'claude');
  metricsRecord(storagePath, { id: 'a', at: daysAgo(40) });
  assert.equal(compactMetrics({ storagePath, retention, now: NOW }), 1);
  metricsRecord(storagePath, { id: 'b', at: daysAgo(45) });
  assert.equal(compactMetrics({ storagePath, retention, now: new Date(NOW.getTime() + 3_600_000) }), undefined, 'not due yet');
  assert.equal(readMetrics(storagePath).records.length, 1);
  assert.equal(compactMetrics({ storagePath, retention, now: new Date(NOW.getTime() + 2 * DAY) }), 1, 'due again after a day');
  metricsRecord(storagePath, { id: 'c', at: new Date(NOW.getTime() + 2 * DAY) });
  assert.equal(readMetrics(storagePath).records.length, 1);
});

test('a crash between the snapshot write and the journal restart loses and double-counts nothing', (t) => {
  const storagePath = path.join(directory(t), 'metrics.json');
  metricsRecord(storagePath, { id: 'kept', at: daysAgo(1) });
  const journal = fs.readFileSync(`${storagePath}.journal`, 'utf8');
  compactMetrics({ storagePath, retention: retentionFromEnv({}, 'claude'), now: NOW });
  fs.writeFileSync(`${storagePath}.journal`, journal, { mode: 0o600 }); // the journal reset never happened
  assert.equal(readMetrics(storagePath).records.length, 1);
});

test('compaction keeps the statusline totals of the retained window', (t) => {
  const storagePath = path.join(directory(t), 'metrics.json');
  for (let index = 0; index < 5; index += 1) metricsRecord(storagePath, { id: `r${index}`, at: daysAgo(index) });
  const before = readMetrics(storagePath).records.reduce((sum, record) => sum + record.estimatedInputTokens, 0);
  compactMetrics({ storagePath, retention: retentionFromEnv({}, 'claude'), now: NOW });
  assert.equal(readMetrics(storagePath).records.reduce((sum, record) => sum + record.estimatedInputTokens, 0), before);
});

function usage({ eventKey, at, host = 'claude', sessionId = 'session-1' }) {
  return {
    schema: 'sando-provider-usage/v1', version: 1, eventKey, host, source: 'transcript', at, sessionId, turnId: eventKey,
    inputTokens: 10, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 2, reasoningOutputTokens: 0, totalTokens: 12,
  };
}

test('provider usage prunes expired records of the retained host in the same write, and re-adding one does not stick', (t) => {
  const storagePath = path.join(directory(t), 'provider-usage.json');
  const retention = retentionFromEnv({}, 'claude');
  const old = usage({ eventKey: 'old', at: daysAgo(60).toISOString() });
  const codex = usage({ eventKey: 'codex-old', at: daysAgo(60).toISOString(), host: 'codex' });
  const fresh = usage({ eventKey: 'fresh', at: daysAgo(1).toISOString() });
  appendProviderUsage({ storagePath, records: [old, codex, fresh] });
  assert.equal(readProviderUsage(storagePath).records.length, 3);

  appendProviderUsage({ storagePath, records: [], retention, now: NOW.getTime() });
  assert.deepEqual(readProviderUsage(storagePath).records.map(({ eventKey }) => eventKey).sort(), ['codex-old', 'fresh']);
  appendProviderUsage({ storagePath, records: [old], retention, now: NOW.getTime() });
  assert.deepEqual(readProviderUsage(storagePath).records.map(({ eventKey }) => eventKey).sort(), ['codex-old', 'fresh']);
});

test('collectProviderUsage threads retention through to the stored state', (t) => {
  const dir = directory(t);
  const storagePath = path.join(dir, 'provider-usage.json');
  const transcriptPath = path.join(dir, 'transcript.jsonl');
  const line = (uuid, timestamp) => JSON.stringify({
    type: 'assistant', uuid, timestamp, message: { usage: { input_tokens: 10, output_tokens: 2 } },
  });
  fs.writeFileSync(transcriptPath, `${line('a-old', '2026-09-01T00:00:00.000Z')}\n${line('a-new', new Date().toISOString())}\n`);
  collectProviderUsage({
    host: 'claude', transcriptPath, sessionId: 's', turnId: 't', storagePath, retention: retentionFromEnv({}, 'claude'),
  });
  assert.equal(readProviderUsage(storagePath).records.length, 1);
});

test('the statusline keeps its session total across compaction; only the host-wide fallback is windowed', (t) => {
  const dir = directory(t);
  const metricsPath = path.join(dir, 'metrics.json');
  const providerUsagePath = path.join(dir, 'provider-usage.json');
  metricsRecord(metricsPath, { id: 'old-1', at: daysAgo(80), sessionId: 'old-session' });
  metricsRecord(metricsPath, { id: 'old-2', at: daysAgo(70), sessionId: 'old-session' });
  metricsRecord(metricsPath, { id: 'live-1', at: daysAgo(3), sessionId: 'live-session' });
  metricsRecord(metricsPath, { id: 'live-2', at: daysAgo(1), sessionId: 'live-session' });
  const snapshot = (sessionId) => readStatusSnapshot({ metricsPath, providerUsagePath, host: 'claude', sessionId }).metrics;
  const sessionBefore = snapshot('live-session');
  const hostBefore = snapshot(undefined);

  compactMetrics({ storagePath: metricsPath, retention: retentionFromEnv({}, 'claude'), now: NOW });
  assert.deepEqual(snapshot('live-session'), sessionBefore, 'the session the statusline shows is untouched');
  assert.equal(snapshot('old-session'), undefined, 'a session that ended beyond retention is gone');
  const hostAfter = snapshot(undefined);
  assert.ok(hostAfter.savedTokens < hostBefore.savedTokens && hostAfter.savedTokens === sessionBefore.savedTokens,
    'without a session id the total covers the retained window');
});
