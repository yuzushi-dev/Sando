import fs from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const source = path.join(root, 'packages/sando/src');

// Every module the Codex bundles carry (adapter and plugin).
const SHARED_MODULES = ['core.mjs', 'routing.mjs', 'active-session.mjs', 'statusline.mjs', 'metrics.mjs', 'redaction-profile.mjs', 'redaction-config.mjs', 'secret-redaction.mjs', 'adaptive-control.mjs', 'paired-accounting.mjs', 'pricing.mjs', 'benchmark-accounting.mjs', 'provider-usage.mjs', 'accounting-cli.mjs', 'context-footprint.mjs', 'context-classifier.mjs', 'context-capture.mjs', 'responses-usage.mjs', 'context-audit-cli.mjs', 'f1-telemetry.mjs', 'f4-telemetry.mjs', 'result-disclosure.mjs', 'artifact-recovery.mjs', 'artifact-store.mjs', 'mcp-delivery.mjs', 'artifact-cli.mjs', 'output-transform-cli.mjs', 'artifact-lifecycle.mjs', 'gateway-gate.mjs', 'gateway-gate-cli.mjs', 'lazy-mcp-gateway.mjs', 'lazy-mcp-gateway-stdio.mjs', 'history-disclosure.mjs', 'history-archive.mjs', 'exec-capture.mjs', 'context-transform.mjs', 'semantic-judge.mjs', 'semantic-gate.mjs', 'history-budget.mjs', 'history-dedupe.mjs', 'history-shake.mjs', 'history-structure.mjs', 'proxy.mjs', 'proxy-metrics.mjs', 'telemetry.mjs', 'telemetry-cli.mjs', 'telemetry-flush-entry.mjs', 'session-start.mjs', 'user-prompt-submit.mjs', 'version.mjs'];

// The Claude plugin is installed per user, so it ships only what its hooks, MCP server and
// statusline load: the transitive import graph of hooks/*.mjs, mcp/server.mjs and statusline.mjs,
// plus lib/telemetry-cli.mjs, which the SessionStart consent message and TELEMETRY.md point users
// at. lib/hook-entry.mjs and lib/mcp-entry.mjs are hand-maintained, not synced. The payload test
// (packages/sando/tests/claude-payload.test.mjs) recomputes the graph and fails on any file outside it.
const CLAUDE_MODULES = [
  'hook-cli.mjs', 'core.mjs', 'routing.mjs', 'result-disclosure.mjs', 'redaction-config.mjs', 'redaction-profile.mjs',
  'artifact-store.mjs', 'artifact-lifecycle.mjs', 'artifact-recovery.mjs', 'slice.mjs',
  'metrics.mjs', 'provider-usage.mjs', 'paired-accounting.mjs', 'pricing.mjs', 'responses-usage.mjs',
  'statusline.mjs', 'session-start.mjs', 'user-prompt-submit.mjs', 'version.mjs',
  'telemetry.mjs', 'telemetry-flush-entry.mjs', 'telemetry-cli.mjs', 'adoption.mjs', 'adoption-cli.mjs',
];

// The Codex plugin payload (plugins/sando) is installed per user too, so it ships only the
// transitive import graph of hooks/*.mjs, mcp/server.mjs and bin/sando (cli.mjs), plus the
// telemetry flush/cli entries that are spawned or named at runtime. bin/sando stays because
// lib/enforcement.mjs rewrites Bash commands to `bin/sando exec|read|grep` (SANDO_SHELL_WRAP is
// on by default). The hand-maintained modules (hook-entry, mcp-entry, mcp-tools, enforcement,
// artifacts, coverage) are not synced. The payload test (packages/sando/tests/codex-payload.test.mjs)
// recomputes the graph and fails on any file outside it. adapters/codex/sando/lib keeps SHARED_MODULES.
const CODEX_PLUGIN_MODULES = [
  'accounting-cli.mjs', 'active-session.mjs', 'artifact-cli.mjs', 'artifact-lifecycle.mjs', 'artifact-recovery.mjs', 'artifact-store.mjs', 'context-audit-cli.mjs', 'context-footprint.mjs', 'core.mjs', 'exec-capture.mjs', 'gateway-gate-cli.mjs', 'gateway-gate.mjs', 'mcp-delivery.mjs', 'metrics.mjs', 'paired-accounting.mjs', 'pricing.mjs', 'provider-usage.mjs', 'redaction-config.mjs', 'redaction-profile.mjs', 'responses-usage.mjs', 'result-disclosure.mjs', 'routing.mjs', 'session-start.mjs', 'slice.mjs', 'telemetry-cli.mjs', 'telemetry-flush-entry.mjs', 'telemetry.mjs', 'user-prompt-submit.mjs', 'version.mjs',
];

const bundles = [
  { directory: 'adapters/codex/sando/lib', modules: ['slice.mjs', 'adoption.mjs', 'adoption-cli.mjs', ...SHARED_MODULES], pricing: true },
  // pricing/ stays: cli.mjs -> accounting-cli.mjs -> pricing.mjs loadPricingProfile reads it.
  { directory: 'plugins/sando/lib', modules: CODEX_PLUGIN_MODULES, pricing: true },
  // No pricing/: lib/pricing.mjs only reads it through loadPricingProfile, which no Claude entrypoint calls.
  { directory: 'adapters/claude/sando/lib', modules: CLAUDE_MODULES, pricing: false },
];

for (const { directory, modules, pricing: withPricing } of bundles) {
  if (withPricing) {
    const pricing = path.join(root, directory, '..', 'pricing');
    await fs.mkdir(pricing, { recursive: true });
    for (const file of await fs.readdir(path.join(root, 'packages/sando/pricing'))) {
      if (file.endsWith('.json')) await fs.copyFile(path.join(root, 'packages/sando/pricing', file), path.join(pricing, file));
    }
  }
  await fs.mkdir(path.join(root, directory), { recursive: true });
  for (const file of new Set(modules)) {
    await fs.copyFile(path.join(source, file), path.join(root, directory, file));
  }
}
