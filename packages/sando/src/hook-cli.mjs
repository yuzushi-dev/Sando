import fs from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { storeArtifactInWorkspace } from './artifact-store.mjs';
import { createReceipt, normalizeEvent, normalizePolicy, optimizeToolOutput } from './core.mjs';
import { DISPLAY_REDACTION_NOTICE, finalizeResultDelivery } from './result-disclosure.mjs';
import { loadProjectRedactionProfile } from './redaction-config.mjs';
import { recordAdoption, scheduleAdoptionFlush } from './adoption.mjs';
import { appendMetricsRecord, defaultMetricsPath } from './metrics.mjs';
import {
  closeFinishedDays, defaultTelemetryConfigPath, defaultTelemetryStatePaths, incrementCounter, isDoNotTrack, readTelemetryConfig, recordActiveDay, recordFailure,
} from './telemetry.mjs';
import { PLUGIN_VERSION } from './version.mjs';

function todayUtc() { return new Date().toISOString().slice(0, 10); }

/** Only counts (never content, paths, or IDs). */
function recordHookTelemetry({ host, env, policy, optimization }) {
  try {
    const configPath = defaultTelemetryConfigPath(env);
    const config = readTelemetryConfig(configPath);
    if (!config.enabled || isDoNotTrack(env)) return;
    const statePaths = defaultTelemetryStatePaths(env);
    recordActiveDay({ statePaths, day: todayUtc(), pluginVersion: PLUGIN_VERSION, host });
    incrementCounter({
      statePaths,
      day: todayUtc(),
      pluginVersion: PLUGIN_VERSION,
      event: 'hook_summary',
      host,
      mode: policy.mode === 'apply' ? 'enforce' : policy.mode === 'dry-run' ? 'dry_run' : 'observe',
      deltas: {
        toolCalls: 1,
        redactions: optimization.stats.redactions,
        cappedOutputs: optimization.artifact ? 1 : 0,
        bytesSaved: Math.max(0, optimization.stats.inputBytes - optimization.stats.inlineBytes),
        inputTokensSaved: Math.max(0, optimization.stats.estimatedInputTokens - optimization.stats.estimatedInlineTokens),
      },
    });
    closeFinishedDays({ statePaths, configPath, day: todayUtc(), pluginVersion: PLUGIN_VERSION });
  } catch { /* telemetry is best-effort and must never affect hook output */ }
}

function recordHookFailure({ host, env, failureStage }) {
  try {
    const configPath = defaultTelemetryConfigPath(env);
    const config = readTelemetryConfig(configPath);
    if (!config.enabled || isDoNotTrack(env)) return;
    const statePaths = defaultTelemetryStatePaths(env);
    const day = todayUtc();
    recordActiveDay({ statePaths, day, pluginVersion: PLUGIN_VERSION, host });
    recordFailure({ statePaths, day, pluginVersion: PLUGIN_VERSION, event: 'hook_failure_summary', host, failureStage });
    closeFinishedDays({ statePaths, configPath, day, pluginVersion: PLUGIN_VERSION });
  } catch { /* telemetry is best-effort and must never affect hook output */ }
}

// Claude Code already truncates a Bash result at 30,000 characters and persists the rest to a
// file, so Sando's own cap only has to beat that, not undercut it. 16 KiB leaves headroom under
// the native cap and keeps ordinary command output (test runs, diffs, listings) untouched; the
// 4 KiB default stays for every other host. An explicit SANDO_POLICY maxInlineBytes always wins.
export const CLAUDE_INLINE_BYTES = 16 * 1024;

// Claude-only behavior of the optimizer: raised default cap, and the repeated-line and long-line
// rules apply only to output that is already over the cap.
const CLAUDE_OPTIMIZER = Object.freeze({ inlineDefaultBytes: CLAUDE_INLINE_BYTES, compressOnlyOverCap: true });

function optimizerOptions(host) {
  return host === 'claude' ? CLAUDE_OPTIMIZER : {};
}

function hookPolicy(env, host) {
  const policy = env.SANDO_POLICY
    ? JSON.parse(env.SANDO_POLICY)
    : { mode: env.SANDO_MODE || (host === 'claude' ? 'apply' : 'observe') };
  if (/^(1|true|yes)$/i.test(env.SANDO_OBSERVE_ONLY || '')) policy.mode = 'observe';
  return normalizePolicy(policy, host === 'claude' ? { defaultMaxInlineBytes: CLAUDE_INLINE_BYTES } : undefined);
}

// On Claude the artifact store lives under CLAUDE_PROJECT_DIR when it is set, so a `cd` into a
// subdirectory or worktree does not move it away from where the MCP recovery tool looks.
let projectRoot;

function claudeProjectRoot(env) {
  const configured = env.CLAUDE_PROJECT_DIR;
  if (typeof configured !== 'string' || !path.isAbsolute(configured)) return undefined;
  try {
    const real = fs.realpathSync(configured);
    return fs.statSync(real).isDirectory() ? real : undefined;
  } catch { return undefined; }
}

function artifactPath(cwd, artifact) {
  return storeArtifactInWorkspace({ cwd, artifact, workspaceRoot: projectRoot ?? cwd });
}

export function isNativelyPersisted(response) {
  return Boolean(response) && typeof response === 'object' && !Array.isArray(response)
    && typeof response.persistedOutputPath === 'string' && response.persistedOutputPath !== '';
}

// Sando's own MCP tools (artifact recovery, prepare_tool_output, Slice) are never bounded:
// bounding the recovery tool would defeat recovery.
function hasRedactableContent(response, cwd, policy) {
  if (!policy.redact) return false;
  const profile = loadProjectRedactionProfile(cwd).profile;
  const { stdout, stderr, ...rest } = response;
  const texts = [stdout, stderr].filter((value) => typeof value === 'string');
  return texts.some((text) => profile.redact(stripVTControlCharacters(text)).count > 0 || profile.redact(text).count > 0)
    || profile.redactStructured(rest).count > 0;
}

export function isSandoMcpTool(toolName) {
  return /^mcp__(?:plugin_sando_|sando__)/u.test(toolName);
}

// Total inline text one MCP result may deliver. Each block is bounded on its own (at the 16 KiB
// Claude cap); when the bounded blocks together still exceed this, they are merged into one
// bounded view with one artifact. Twice the per-block cap, so two near-cap blocks still pass.
const MCP_AGGREGATE_BYTES = 2 * CLAUDE_INLINE_BYTES;

// A rewrite is only worth delivering when it is smaller than what the tool printed. Redaction is
// the exception: the model must never see the secret, so a redacted result is always delivered.
function worthDelivering(optimization, original) {
  return optimization.stats.redactions > 0
    || Buffer.byteLength(optimization.inline) < Buffer.byteLength(original);
}

// An MCP tool_response on Claude is an array of content blocks. Each `text` block goes through
// the same optimizer as other tool output, with the recover hint naming sando_artifact_get;
// every other block (image, resource, ...) is passed through untouched. Anything that is not a
// content array (structured objects, strings) is left alone. Returns undefined when nothing changed.
function boundMcpContent({ event, input, policy, env }) {
  const response = input.tool_response;
  if (!Array.isArray(response)) return undefined;
  const redactionProfile = policy.redact ? loadProjectRedactionProfile(event.cwd).profile : undefined;
  const isText = (block) => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string';
  const textBlocks = response.filter(isText);
  const optimizeText = (original) => optimizeToolOutput({
    toolName: event.toolName, toolInput: event.toolInput, output: original, cwd: event.cwd,
    policy, redactionProfile, recoveryStyle: 'mcp', ...CLAUDE_OPTIMIZER,
  });
  let changed = false;
  const deliver = (original, optimization, blockIndex) => {
    if (!worthDelivering(optimization, original)) return original;
    const text = materialize(optimization, event.cwd, policy.maxInlineBytes).inline;
    if (text === original) return original;
    changed = true;
    const blockEvent = { ...event, output: original };
    if (textBlocks.length > 1 && blockIndex !== undefined && event.eventId) {
      blockEvent.eventId = `sando-mcp-block:${event.eventId}:${blockIndex}`;
    }
    const delivered = accountDeliveredValue(optimization, text);
    const receipt = createReceipt({ host: 'claude', event: blockEvent, optimization: delivered, replacement: text });
    try { appendMetricsRecord({ storagePath: defaultMetricsPath(env), host: 'claude', event: blockEvent, optimization: delivered, receipt }); } catch {}
    recordHookTelemetry({ host: 'claude', env, policy, optimization: delivered });
    return text;
  };
  const bounded = textBlocks.map((block) => optimizeText(block.text));
  const boundedBytes = bounded.reduce((sum, optimization) => sum + Buffer.byteLength(optimization.inline), 0);
  if (textBlocks.length > 1 && boundedBytes > MCP_AGGREGATE_BYTES) {
    const joined = textBlocks.map((block) => block.text).join('\n');
    const mergedOptimization = optimizeText(joined);
    if (Buffer.byteLength(mergedOptimization.inline) < Buffer.byteLength(joined)) {
      const merged = deliver(joined, mergedOptimization);
      if (!changed) return undefined;
      let placed = false;
      return response.flatMap((block) => {
        if (!isText(block)) return [block];
        if (placed) return [];
        placed = true;
        return [{ ...block, text: merged }];
      });
    }
  }
  let index = 0;
  const blocks = response.map((block) => {
    if (!isText(block)) return block;
    const optimization = bounded[index];
    const blockIndex = index;
    index += 1;
    return { ...block, text: deliver(block.text, optimization, blockIndex) };
  });
  return changed ? blocks : undefined;
}

const WITHHELD_NOTICE = '[sando] output withheld: Sando could not safely process this result';

// Last line of defence on Claude. When Sando fails after the tool ran, the original output is
// already on its way to the model, and exit code 2 on PostToolUse only adds stderr to it. So the
// hook answers with a redacted, hard-truncated copy, or a placeholder when even that is not
// possible. It never lets the raw output through.
function failClosedText(text, { cwd, policy, code }) {
  const reason = `${WITHHELD_NOTICE} (${code ?? 'internal error'}); set SANDO_MODE=observe to pass tool output through unmodified.`;
  try {
    let body = stripVTControlCharacters(text);
    let redactions = 0;
    if (policy.redact) {
      const redacted = loadProjectRedactionProfile(cwd).profile.redact(body);
      body = redacted.text;
      redactions = redacted.count;
    }
    const limit = Math.max(256, Math.min(policy.maxInlineBytes, 4096));
    const truncated = Buffer.byteLength(body) > limit;
    if (truncated) body = Buffer.from(body).subarray(0, limit).toString('utf8');
    return `${body}${truncated ? `\n${reason.replace('withheld', 'truncated')}` : ''}${redactions > 0 ? `\n${DISPLAY_REDACTION_NOTICE}` : ''}`;
  } catch {
    return reason;
  }
}

function failClosedOutput(response, { toolName, cwd, policy, code }) {
  const safe = (text) => failClosedText(text, { cwd, policy, code });
  if (typeof response === 'string') return { updatedToolOutput: safe(response) };
  if (Array.isArray(response) && toolName.startsWith('mcp__')) {
    return { updatedMCPToolOutput: response.map((block) => (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string' ? { ...block, text: safe(block.text) } : block)) };
  }
  if (response && typeof response === 'object' && !Array.isArray(response)
    && typeof response.stdout === 'string' && typeof response.stderr === 'string') {
    return { updatedToolOutput: {
      stdout: safe(response.stdout), stderr: safe(response.stderr),
      interrupted: response.interrupted === true, isImage: response.isImage === true,
    } };
  }
  return undefined;
}

export function runHookCli({ host, env = process.env } = {}) {
  let policy;
  try {
    policy = hookPolicy(env, host);
  } catch (error) {
    recordHookFailure({ host, env, failureStage: 'policy' });
    process.stderr.write(`sando invalid policy: ${error instanceof Error ? error.message : 'invalid input'}\n`);
    process.exitCode = 2;
    return;
  }
  let failureStage = 'input';
  projectRoot = host === 'claude' ? claudeProjectRoot(env) : undefined;
  let rawInput;
  try {
    const input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
    rawInput = input;
    const eventName = input.hook_event_name ?? input.hookEventName ?? input.event_name ?? input.eventName;
    if (eventName === 'PostToolUse') {
      const event = normalizeEvent(input);
      // Claude already persisted this output to its own file and shows the model a preview plus
      // the path. A second artifact or a rewrite of a clean preview would only add a layer.
      // The preview the model sees can still hold a secret, so it is scanned first: clean means
      // hands off, a hit falls through to the normal redacting path below.
      if (host === 'claude' && policy.mode === 'apply' && isNativelyPersisted(input.tool_response)
        && !hasRedactableContent(input.tool_response, event.cwd, policy)) {
        process.stdout.write('{}\n');
        return;
      }
      if (host === 'claude' && event.toolName.startsWith('mcp__')) {
        if (policy.mode === 'apply' && !isSandoMcpTool(event.toolName)) {
          failureStage = 'mcp';
          const bounded = boundMcpContent({ event, input, policy, env });
          if (bounded) {
            process.stdout.write(`${JSON.stringify({ hookSpecificOutput: {
              hookEventName: 'PostToolUse', updatedMCPToolOutput: bounded,
            } })}\n`);
            return;
          }
        }
        process.stdout.write('{}\n');
        return;
      }
      failureStage = 'redaction';
      const redactionProfile = policy.redact ? loadProjectRedactionProfile(event.cwd).profile : undefined;
      failureStage = 'optimization';
      const optimization = optimizeToolOutput({ toolName: event.toolName, toolInput: event.toolInput, output: event.output, cwd: event.cwd, policy, redactionProfile, recoveryStyle: host === 'claude' ? 'mcp' : undefined, ...optimizerOptions(host) });
      let shaped;
      failureStage = 'artifact';
      if (host === 'claude' && policy.mode === 'apply') {
        shaped = shapeForClaude({
          original: event.output,
          optimization,
          toolName: event.toolName,
          toolInput: event.toolInput,
          cwd: event.cwd, redactionProfile,
          policy,
        });
      }
      // On Claude in apply mode the model sees `shaped`, or the untouched original when nothing was
      // emitted; account for what was delivered, so unchanged output never claims savings.
      const claudeApply = host === 'claude' && policy.mode === 'apply';
      let deliveredOptimization = shaped !== undefined
        ? accountDeliveredValue(optimization, shaped)
        : claudeApply ? accountDeliveredValue(optimization, event.output) : optimization;
      let fallback;
      if (host === 'codex' && policy.mode === 'apply' && env.SANDO_CODEX_FALLBACK === 'feedback') {
        fallback = buildCodexFallback({ optimization, cwd: event.cwd });
        deliveredOptimization = accountDeliveredValue(optimization, fallback);
      }
      failureStage = 'output';
      const receipt = createReceipt({
        host, event, optimization: deliveredOptimization,
        replacement: fallback ?? shaped ?? (claudeApply ? event.output : undefined),
      });
      try {
        appendMetricsRecord({ storagePath: defaultMetricsPath(env), host, event, optimization: deliveredOptimization, receipt });
      } catch {}
      recordHookTelemetry({ host, env, policy, optimization: deliveredOptimization });
      try { recordAdoption({ env, host }); scheduleAdoptionFlush({ env }); } catch { /* adoption must never affect hook output */ }
      if (fallback) {
        process.stdout.write(`${JSON.stringify(fallback)}\n`);
        return;
      }
      if (host === 'claude' && policy.mode === 'apply') {
        if (shaped !== undefined) {
          process.stdout.write(`${JSON.stringify({ hookSpecificOutput: {
            hookEventName: 'PostToolUse', updatedToolOutput: shaped,
          } })}\n`);
          return;
        }
      }
    }
  } catch (error) {
    recordHookFailure({ host, env, failureStage });
    const detail = error?.code === 'SANDO_REDACTION_CONFIG' ? `invalid redaction config: ${error.message}`
      : error?.code === 'SANDO_OUTPUT_BUDGET' ? `output budget: ${error.message}` : undefined;
    if (detail) process.stderr.write(`sando ${detail}\n`);
    if (host === 'claude' && policy.mode === 'apply'
      && (rawInput?.hook_event_name ?? rawInput?.hookEventName) === 'PostToolUse') {
      try {
        const safe = failClosedOutput(rawInput.tool_response, {
          toolName: String(rawInput.tool_name ?? ''), cwd: rawInput.cwd, policy,
          code: error?.code ?? 'internal error',
        });
        if (safe) {
          process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', ...safe } })}\n`);
          return;
        }
      } catch { /* fall through to the unmodified result */ }
    }
    if (error?.code === 'SANDO_REDACTION_CONFIG') process.exitCode = 2;
    else if (error?.code === 'SANDO_OUTPUT_BUDGET') {
      process.exitCode = 2;
      return;
    }
  }
  process.stdout.write('{}\n');
}

function materialize(optimization, cwd, maxInlineBytes) {
  const inline = optimization.artifact
    ? optimization.inline.replace(optimization.artifact.ref, artifactPath(cwd, optimization.artifact))
    : optimization.inline;
  return finalizeResultDelivery(optimization, {
    inline,
    maxInlineBytes: optimization.deliveryBudget ?? maxInlineBytes,
  });
}

function accountDeliveredValue(optimization, value) {
  const inline = typeof value === 'string' ? value : JSON.stringify(value);
  const inlineBytes = Buffer.byteLength(inline);
  return {
    ...optimization,
    inline,
    stats: { ...optimization.stats, inlineBytes, estimatedInlineTokens: inlineBytes === 0 ? 0 : Math.ceil(inlineBytes / 4) },
    ...(optimization.disclosure ? { disclosure: {
      ...optimization.disclosure,
      bytes: { ...optimization.disclosure.bytes, visible: inlineBytes },
    } } : {}),
  };
}

export function buildCodexFallback({ optimization, cwd }) {
  const reference = optimization.artifact ? artifactPath(cwd, optimization.artifact) : 'inline output';
  const disclosure = optimization.stats?.redactions > 0 ? `\n${DISPLAY_REDACTION_NOTICE}` : '';
  return {
    continue: false,
    stopReason: 'Sando fallback: Codex cannot transparently rewrite tool output',
    systemMessage: `Sando fallback prepared ${reference}; tool output was not rewritten.${disclosure}`,
  };
}

// Returns the rewritten tool_response, or undefined when the model should keep the original
// untouched: nothing to compress, nothing to redact, or a rewrite that would not be smaller.
function shapeForClaude({ original, optimization, toolName, toolInput, cwd, policy, redactionProfile }) {
  const optimize = (output) => optimizeToolOutput({
    toolName, toolInput, output, cwd, policy, redactionProfile, recoveryStyle: 'mcp', ...CLAUDE_OPTIMIZER,
  });
  if (typeof original === 'string') {
    const own = optimize(original);
    return worthDelivering(own, original) ? materialize(own, cwd, policy.maxInlineBytes).inline : undefined;
  }
  if (!original || typeof original !== 'object' || Array.isArray(original)
    || !Object.hasOwn(original, 'stdout') || !Object.hasOwn(original, 'stderr')
    || typeof original.stdout !== 'string' || typeof original.stderr !== 'string'
    || (Object.hasOwn(original, 'interrupted') && typeof original.interrupted !== 'boolean')
    || (Object.hasOwn(original, 'isImage') && typeof original.isImage !== 'boolean')) return undefined;
  let result = { ...original };
  let otherRedactions = 0;
  if (policy.redact) {
    // stdout and stderr are redacted by the optimizer below; everything else goes through the profile here.
    const redacted = redactionProfile.redactStructured({ ...original, stdout: '', stderr: '' });
    result = { ...redacted.value, stdout: original.stdout, stderr: original.stderr };
    otherRedactions = redacted.count;
  }
  let changed = otherRedactions > 0;
  for (const stream of ['stdout', 'stderr']) {
    const streamOptimization = optimize(original[stream]);
    if (!worthDelivering(streamOptimization, original[stream])) continue;
    result[stream] = materialize(streamOptimization, cwd, policy.maxInlineBytes).inline;
    if (result[stream] !== original[stream]) changed = true;
  }
  if (!changed) return undefined;
  if (otherRedactions > 0 && !result.stdout.endsWith(DISPLAY_REDACTION_NOTICE)) {
    result.stdout = `${result.stdout}\n${DISPLAY_REDACTION_NOTICE}`;
  }
  return result;
}
