import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// End-to-end behavior of the installed Claude PostToolUse hook: what the model is left with for
// ordinary Bash and MCP output, and the cases where Sando must stay out of the way.
const root = path.resolve(import.meta.dirname, '../../../adapters/claude/sando');
const hook = path.join(root, 'hooks/post-tool-use.mjs');
const CAP = 16 * 1024;

function sandbox(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sando-claude-slim-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function run(t, { toolName = 'Bash', command = 'seq 1 3000', response, env = {} }) {
  const cwd = sandbox(t);
  const result = spawnSync(process.execPath, [hook], {
    input: JSON.stringify({
      hook_event_name: 'PostToolUse', tool_name: toolName, tool_input: { command }, tool_response: response, cwd,
    }),
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH, HOME: cwd, DO_NOT_TRACK: '1', CLAUDE_PROJECT_DIR: cwd,
      XDG_CONFIG_HOME: path.join(cwd, 'config'), XDG_STATE_HOME: path.join(cwd, 'state'), ...env,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return { cwd, output: JSON.parse(result.stdout) };
}

const bash = (stdout, extra = {}) => ({ stdout, stderr: '', interrupted: false, isImage: false, noOutputExpected: false, ...extra });
const numbered = (count) => Array.from({ length: count }, (_, index) => String(index + 1)).join('\n');
const bytes = (text) => Buffer.byteLength(text);

test('Bash output under the cap is not rewritten', (t) => {
  const small = numbered(650); // ~2.5 KB
  assert.ok(bytes(small) > 2300 && bytes(small) < 4096);
  assert.deepEqual(run(t, { response: bash(small) }).output, {});
  const medium = numbered(2800); // ~12 KB: above the old 4 KiB cap, below the new one
  assert.ok(bytes(medium) > 4096 && bytes(medium) < CAP);
  const { cwd, output } = run(t, { response: bash(medium) });
  assert.deepEqual(output, {});
  assert.equal(fs.existsSync(path.join(cwd, '.sando')), false, 'no artifact for an unchanged result');
});

test('Bash output over the cap is compressed to the cap with a recovery hint', (t) => {
  const large = numbered(4500); // ~21 KB
  assert.ok(bytes(large) > 20_000);
  const { cwd, output } = run(t, { response: bash(large) });
  const delivered = output.hookSpecificOutput.updatedToolOutput;
  assert.ok(bytes(delivered.stdout) <= CAP, `${bytes(delivered.stdout)} bytes`);
  assert.ok(bytes(delivered.stdout) > 4096, 'uses the raised cap, not the old 4 KiB one');
  assert.match(delivered.stdout, /recover: sando_artifact_get ref=sando:sha256:/);
  assert.match(delivered.stdout, /\[middle elided\]/);
  assert.equal(delivered.noOutputExpected, false, 'unrelated fields are preserved');
  const artifacts = fs.readdirSync(path.join(cwd, '.sando/sando/artifacts'));
  assert.equal(artifacts.length, 1);
  assert.equal(fs.readFileSync(path.join(cwd, '.sando/sando/artifacts', artifacts[0]), 'utf8'), large);
});

test('an over-wide line does not force the artifact route while the output is under the cap', (t) => {
  const wide = `${numbered(300)}\n${'w'.repeat(2000)}\n${numbered(300)}`;
  assert.ok(bytes(wide) < CAP);
  const { cwd, output } = run(t, { response: bash(wide) });
  assert.deepEqual(output, {});
  assert.equal(fs.existsSync(path.join(cwd, '.sando')), false);
});

test('over-wide lines are cut once the output is over the cap', (t) => {
  const huge = `${numbered(200)}\n${'w'.repeat(40_000)}\n${numbered(200)}`;
  const { output } = run(t, { response: bash(huge) });
  const stdout = output.hookSpecificOutput.updatedToolOutput.stdout;
  assert.ok(bytes(stdout) <= CAP);
  assert.match(stdout, /recover: sando_artifact_get/);
});

test('repeated-line collapsing only happens when the output is already over the cap', (t) => {
  const under = Array.from({ length: 400 }, () => 'same line repeated').join('\n'); // ~7 KB
  assert.ok(bytes(under) < CAP);
  assert.deepEqual(run(t, { response: bash(under) }).output, {});
  const over = `head\n${Array.from({ length: 1500 }, () => 'same line repeated').join('\n')}\ntail`; // ~27 KB
  assert.ok(bytes(over) > CAP);
  const stdout = run(t, { response: bash(over) }).output.hookSpecificOutput.updatedToolOutput.stdout;
  assert.match(stdout, /\[sando repeated x1500\]/);
  assert.ok(bytes(stdout) < bytes(over));
});

test('output Claude already persisted to a file is left to Claude: no artifact, no rewrite', (t) => {
  const preview = numbered(5500).slice(0, 30_000);
  const { cwd, output } = run(t, {
    response: bash(preview, { persistedOutputPath: '/tmp/claude/tool-results/abc.txt', persistedOutputSize: 43_893 }),
  });
  assert.deepEqual(output, {});
  assert.equal(fs.existsSync(path.join(cwd, '.sando')), false);
});

test('persisted output with a secret in the preview is redacted; a clean one is left alone', (t) => {
  const persisted = { persistedOutputPath: '/tmp/claude/tool-results/abc.txt', persistedOutputSize: 43_893 };
  const secret = `${numbered(300)}\npassword=persisted-secret-42\n${numbered(300)}`;
  const { output } = run(t, { response: bash(secret, persisted) });
  const delivered = output.hookSpecificOutput.updatedToolOutput;
  assert.doesNotMatch(JSON.stringify(output), /persisted-secret-42/);
  assert.match(delivered.stdout, /display redacted/);
  assert.equal(delivered.persistedOutputPath, persisted.persistedOutputPath);
  const clean = run(t, { response: bash(numbered(300), persisted) });
  assert.deepEqual(clean.output, {});
  assert.equal(fs.existsSync(path.join(clean.cwd, '.sando')), false);
});

test('redaction still rewrites output that is under the cap', (t) => {
  const { output } = run(t, { response: bash('token ok\npassword=hunter2-secret\nend') });
  const stdout = output.hookSpecificOutput.updatedToolOutput.stdout;
  assert.doesNotMatch(stdout, /hunter2-secret/);
  assert.match(stdout, /display redacted/);
});

test('a 2 KB output holding a secret is redacted even though it is far under the cap', (t) => {
  const text = `${numbered(450)}\nAuthorization: Bearer under-cap-secret-99\n${numbered(100)}`;
  assert.ok(bytes(text) > 1800 && bytes(text) < 3000);
  const { output } = run(t, { response: bash(text) });
  assert.doesNotMatch(JSON.stringify(output), /under-cap-secret-99/);
  assert.match(output.hookSpecificOutput.updatedToolOutput.stdout, /display redacted/);
});

test('an explicit SANDO_POLICY inline cap wins over the Claude default', (t) => {
  const { output } = run(t, {
    response: bash(numbered(2800)), env: { SANDO_POLICY: JSON.stringify({ mode: 'apply', maxInlineBytes: 1024 }) },
  });
  assert.ok(bytes(output.hookSpecificOutput.updatedToolOutput.stdout) <= 1024);

  // Explicit 16384 or 4096 must also override the 32 KiB source class limit on `cat src/main.js`.
  const source = 'const value = 1234567890;\n'.repeat(900); // ~23 KB: over 16 KiB, under 32 KiB
  assert.ok(bytes(source) > CAP && bytes(source) < 32 * 1024);
  assert.deepEqual(run(t, { command: 'cat src/main.js', response: bash(source) }).output, {}, 'absent maxInlineBytes keeps 32 KiB source limit');
  for (const cap of [16384, 4096]) {
    const res = run(t, {
      command: 'cat src/main.js', response: bash(source),
      env: { SANDO_POLICY: JSON.stringify({ mode: 'apply', maxInlineBytes: cap }) },
    });
    assert.ok(bytes(res.output.hookSpecificOutput.updatedToolOutput.stdout) <= cap, `explicit ${cap} must cap cat of source`);
  }
});

test('MCP text over the cap is bounded; text under it is left alone', (t) => {
  const tool = 'mcp__claude_ai_Atlassian__getConfluencePage';
  const rows = (count) => Array.from({ length: count }, (_, index) => `row ${index} ${'x'.repeat(40)}`).join('\n');
  const big = rows(900); // ~42 KB
  const { output } = run(t, { toolName: tool, response: [{ type: 'text', text: big }] });
  const [block] = output.hookSpecificOutput.updatedMCPToolOutput;
  assert.ok(bytes(block.text) <= CAP && bytes(block.text) > 4096, `${bytes(block.text)} bytes`);
  assert.match(block.text, /recover: sando_artifact_get/);

  const mid = rows(250); // ~12 KB
  assert.ok(bytes(mid) > 4096 && bytes(mid) < CAP);
  assert.deepEqual(run(t, { toolName: tool, response: [{ type: 'text', text: mid }] }).output, {});
  assert.deepEqual(run(t, { toolName: tool, response: [{ type: 'text', text: mid }, { type: 'text', text: mid }] }).output, {});
});

test('MCP blocks that are each under the cap but together over the aggregate are merged', (t) => {
  const tool = 'mcp__claude_ai_Atlassian__getConfluencePage';
  const block = (seed) => ({ type: 'text', text: Array.from({ length: 300 }, (_, index) => `${seed} ${index} ${'y'.repeat(40)}`).join('\n') });
  const blocks = [block('a'), block('b'), block('c')]; // ~15 KB each, ~45 KB total
  assert.ok(blocks.every(({ text }) => bytes(text) < CAP));
  const { output } = run(t, { toolName: tool, response: blocks });
  const delivered = output.hookSpecificOutput.updatedMCPToolOutput;
  assert.equal(delivered.length, 1);
  assert.ok(bytes(delivered[0].text) <= CAP);
});

test('PostToolUse matcher is anchored and fires for Bash, PowerShell, and MCP tools only', (t) => {
  const hooks = JSON.parse(fs.readFileSync(path.join(root, 'hooks/hooks.json'), 'utf8'));
  const [entry] = hooks.hooks.PostToolUse;
  assert.equal(entry.matcher, '^(Bash|PowerShell|mcp__.*)$');
  const matcher = new RegExp(entry.matcher);
  for (const name of ['Bash', 'PowerShell', 'mcp__claude_ai_Atlassian__getConfluencePage']) {
    assert.equal(matcher.test(name), true, name);
  }
  for (const name of ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'MyBash', 'BashExtra', 'foo_mcp__bar']) {
    assert.equal(matcher.test(name), false, name);
  }
  const large = numbered(4500);
  const { output } = run(t, { toolName: 'PowerShell', command: '1..4500', response: bash(large) });
  assert.ok(bytes(output.hookSpecificOutput.updatedToolOutput.stdout) <= CAP);
  assert.match(output.hookSpecificOutput.updatedToolOutput.stdout, /recover: sando_artifact_get ref=sando:sha256:/);
});
