# Capacity-Aware Model Routing

`omp` routes subagent spawns, top-level session defaults, and pre-turn usage-aware fallbacks across connected subscription pools (Anthropic, OpenAI Codex, Google Antigravity, xAI, Kimi, and others) while preserving model quality.

## Overview

At every routing point (`routeModels` in `packages/coding-agent/src/routing/router.ts`), the router:

1. **Adopts live credential changes:** Polls `AuthStorage` (`credentials.poll()`) so accounts added or removed in `agent.db` by another `omp` process take effect immediately without restarting.
2. **Builds the candidate set:**
   - Resolves the configured patterns to concrete models in the live catalog.
   - Appends `retry.fallbackChains[role]` (and model-keyed fallback chains).
   - When `routing.expandCandidates` is enabled (default `true`), includes every available authenticated model in the live catalog matching `enabledModels` (when `enabledModels` is non-empty).
3. **Applies structural and quality exclusions:**
   - Excludes models not present in the current live catalog, unauthenticated models, suppressed selectors (rate-limit cooldowns), models outside `task.agentAccountPools`, models that do not support the requested thinking effort or `task.maxEffort` ceiling, and models whose context window is smaller than the primary model's when known.
   - Compares each candidate against the primary model using `QualityIndex` (`packages/coding-agent/src/routing/quality-index.ts`). A candidate is never placed ahead of the primary if its quality score is below `primaryScore - routing.qualityTolerance`.
   - When no common quality source scores both models, only identity-equal models (`class/family/revision` at the same effort) may substitute.
4. **Samples pool capacity and selects with hysteresis:**
   - Queries `authStorage.health.model(provider, { modelId, sessionId, reserveFraction })` (5-minute cached) and tracks an in-process in-flight subagent counter per provider (incremented at spawn, decremented when the child session ends).
   - Computes capacity weight for each healthy candidate:
     $$\text{weight} = \frac{\text{remainingFraction} \times \text{healthyAccounts} \times (1 + \text{drainBonus})}{1 + \text{inFlight}(\text{provider})}$$
     where `drainBonus` rewards windows with `windowDrainUrgency > 1` so expiring quota is used before reset.
   - Static or environment API keys with `unknown` quota health receive baseline capacity `1` with weight `routing.unknownCapacityWeight / (1 + inFlight(provider))`.
   - **Hysteresis (prompt-cache affinity):** The primary model stays first unless it is ineligible (`depleted`, `reserve`, suppressed, unauthenticated, or outside the account pool) or its weight falls below `routing.switchThreshold × bestEquivalent.weight`.
   - **Tie-breaking:** Primary model first, then the parent session's provider, then higher quality delta.
   - **Degradation:** Chosen equivalent comes first, followed by other eligible equivalents ordered by weight, followed by the original fallback patterns. When all equivalents are exhausted, the original pattern order is returned unchanged so `retry.fallbackChains` degrades normally.

## Quality Sources & Attribution

`QualityIndex` resolves scores per `(model, effort)` from three sources in priority order, and **never mixes scales** in `compare(a, b)`:

1. **Config overrides (`override`):** `routing.qualityOverrides` (`Record<string, number>`) keyed by `provider/model:effort`, `provider/model`, `model:effort`, or `model`.
2. **Artificial Analysis live API (`aa`):** Free-tier endpoint `GET https://artificialanalysis.ai/api/v2/language/models/free` (`page`, `page_size=200`), cached at `<agentDir>/cache/artificial-analysis.json` with `fetchedAt` and attribution `"Data from Artificial Analysis, artificialanalysis.ai"`.
   - Uses stale-while-revalidate and single-flight background refreshes governed by `routing.qualityTtlHours` (default `6` hours). Spawns never block on the network.
   - Respects `X-RateLimit-Remaining`, `X-RateLimit-Reset`, and `Retry-After`. HTTP `401`/`403` disables requests until the configured API key changes; offline errors keep the last good cache.
   - Maps `provider/model:effort` deterministically (lowercased, `.` → `-`, alias table for Kimi/Grok/Cursor IDs, per-effort slugs, `:auto` resolved to the model's maximum supported effort).
3. **Catalog intelligence score (`catalog`):** `Model.int` from the live model registry (`packages/catalog/src/identity/metrics.ts`).

**Identity rule:** The same underlying model served by two providers (matching catalog `identity.class`, `identity.family`, and `identity.revision` at the same effort, such as `anthropic/claude-opus-5-5:high` and `google-antigravity/claude-opus-5-5:high`) always compares as equal quality regardless of score differences.

**Attribution:** Data from Artificial Analysis, artificialanalysis.ai.

## Adding an Artificial Analysis API Key

Create a free API key at <https://artificialanalysis.ai/api-key-management-redirect> (100 requests per 24 hours; a full refresh uses 2 requests).

Configure the key using either method (checked in this order):

1. **AuthStorage (`/login` or `omp` credentials):**
   Run `/login` in `omp`, select **Artificial Analysis** (`artificial-analysis`), and paste your API key, or store an `api_key` credential for provider `artificial-analysis` in `agent.db`. The credential pool adopts external changes live.
2. **Environment variable:**
   ```bash
   export ARTIFICIAL_ANALYSIS_API_KEY="aa_..."
   ```

## Settings

All settings live under `routing.*` in `config.yml` and are read live on hot reload:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `routing.enabled` | `boolean` | `true` | Enable capacity-aware routing at subagent spawn, session start, and pre-turn usage fallback. |
| `routing.expandCandidates` | `boolean` | `true` | Expand candidate pool to all available authenticated models in `enabledModels` meeting the primary's quality. |
| `routing.qualityTolerance` | `number` | `0` | Maximum quality score drop below the primary model admitted as an equivalent candidate. |
| `routing.switchThreshold` | `number` | `0.35` | Hysteresis ratio (`0`–`1`): keep the primary model unless its capacity weight is below `switchThreshold × bestEquivalent.weight`. |
| `routing.unknownCapacityWeight` | `number` | `0.5` | Baseline capacity weight for authenticated models with `unknown` quota health (static/env keys). |
| `routing.qualityTtlHours` | `number` | `6` | Cache TTL in hours for `<agentDir>/cache/artificial-analysis.json` before background revalidation. |
| `routing.catalogRefreshMinutes` | `number` | `30` | Periodic background catalog refresh interval in minutes in main processes (`0` disables). |
| `routing.qualityOverrides` | `Record<string, number>` | `{}` | Per-selector quality score overrides (`override` scale). |
