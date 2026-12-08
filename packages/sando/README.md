# sandoichi

`sandoichi` is Sando's optional JavaScript library. The marketplace plugin is the main product. Install the plugin through the Claude Code or Codex marketplace.

```bash
npm install sandoichi
```

```js
import { optimizeToolOutput, createProviderProxy } from 'sandoichi';
```

Project-specific detectors can be declared in `.sando/redaction.json`:

```json
{
  "schema": "sando-redaction/v1",
  "rules": [
    { "type": "assignment-key", "key": "DATABASE_URL" },
    { "type": "token-prefix", "prefix": "acme_", "minLength": 24, "maxLength": 128 }
  ]
}
```

Built-ins stay enabled. Profiles are declarative and local to the current project; invalid profiles fail visibly.

The library requires Node.js `>=22.23.4 <23` and has no runtime dependencies. Installing it does not install or enable the plugin. The plugin remains the supported host surface; this package exports the bounded output/disclosure runtime, context footprint audit, F1/F3/F4 evidence APIs, provider usage report, paired accounting, and explicit proxy API. Host hooks and MCP registration remain outside the package API.

The provider proxy is pass-through unless request transformation is explicitly enabled. The package installs it as the `sando-proxy` bin (since 0.9.1; the Codex plugin no longer carries it), e.g. `npx -p sandoichi sando-proxy`. Configuration is in the [main project README](https://github.com/yuzushi-dev/Sando#readme).

The recoverable-history strategy is opt-in and keeps eligible results inline when they are below 3,072 bytes by default. Provider-boundary replay measurements are diagnostic paired evidence; they do not predict end-to-end agent behavior or provider billing across workloads.

`computeWeightedUsage` and `summarizePairedSessions` keep mechanical reduction, weighted cost units, and paired-session evidence separate from the provider-usage report's reported cost provenance and coverage. Host-reported list estimates are not billed-cost records. The library does not install hooks, register MCP servers, or make routing/backoff decisions for a host.

For plugin installation, see the [main project README](https://github.com/yuzushi-dev/Sando#readme).

`buildApiUsageRequest`, `estimateApiRequestCost`, and `aggregateApiRequestCosts`
provide explicit per-request API list-price estimates. Load a versioned profile
with `loadPricingProfile(SOL_STANDARD_PROFILE_ID)`. The package ships two Responses profiles, GPT-6.1 Sol Standard (`SOL_STANDARD_PROFILE_ID`) and GPT-6 Luna Standard
(id `openai-gpt-6-luna-standard-2026-10-01`), without regional surcharges. Supply the regional
billing context explicitly; missing counters or unsupported combinations remain
unpriced. Provider-reported amounts and normalized weights stay separate.
Codex subscription consumption is not an API invoice.

Telemetry is off by default. An interactive npm install asks once for consent; see the [full disclosure](https://github.com/yuzushi-dev/Sando/blob/main/TELEMETRY.md).

License: MIT.
