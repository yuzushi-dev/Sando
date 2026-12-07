#!/usr/bin/env node
import fs from 'node:fs';

import { compactMetrics, defaultMetricsPath, retentionFromEnv } from '../lib/metrics.mjs';
import { pairedArmFromEnv, pairedExperimentFromEnv, pairedWorkloadFromEnv } from '../lib/paired-accounting.mjs';
import { collectProviderUsage, defaultProviderUsagePath } from '../lib/provider-usage.mjs';

try {
  const input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  if (input.hook_event_name === 'Stop' && input.transcript_path) {
    const retention = retentionFromEnv(process.env, 'claude');
    collectProviderUsage({
      host: 'claude', transcriptPath: input.transcript_path,
      sessionId: input.session_id ?? null, turnId: input.turn_id ?? null,
      storagePath: defaultProviderUsagePath(), arm: pairedArmFromEnv(process.env),
      experimentId: pairedExperimentFromEnv(process.env), workloadId: pairedWorkloadFromEnv(process.env),
      retention,
    });
    // Metrics retention lives here, not in the PostToolUse hook: that one stays an O(1) append.
    try {
      compactMetrics({ storagePath: defaultMetricsPath(), retention });
    } catch (error) {
      process.stderr.write(`sando metrics compaction failed: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
} catch {
  // Telemetry must never stop the host.
}

process.stdout.write('{}\n');
