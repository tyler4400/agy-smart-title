# Changelog

All notable changes to **agy-smart-title** are documented in this file.

## [0.4.0] - 2026-12-15

Fork maintained by [tyler4400](https://github.com/tyler4400/agy-smart-title).

### Removed
- **Main-model MCP path**: dropped `mcp_config.json`, `mcp/server.mjs`, `hooks/pre-invocation-hook.mjs`, `/internal/set-title`, `remindersDir`, and the `main-model` provider. `gemini-api` is now the default engine; `install:local` cleans these leftovers from existing installs.
- **Panel-based configuration**: removed `/api/config`, `/api/models`, and `/api/backfill`; all configuration is maintained in local `config.json` and Markdown files.

### Added
- **Custom naming rules**: `promptFile` (external `.md`, `~/` or data-dir-relative, 32 KiB limit, with visible fallback warning) and `customPrompt`, wrapped inside `<naming_rules>` within the plugin-managed XML protocol and injection guard. Ships with `prompts/prefix-zh.md` (13-prefix `前缀｜短标题` template) and `config.example.json`.
- **`<keep/>` drift protection in `smart-follow`**: sends existing compliant titles in the untrusted JSON payload so the model can keep accurate main-thread titles while disallowing `<keep/>` on raw first-message fallbacks, banned prefixes, titles lacking a separator when `separatorNormalize` is enabled, or first-run unprefixed host titles under custom rules.
- **Deterministic format rules**: `stripCjkLatinSpace` (enabled by default; removes spaces between Chinese and English while preserving spaces between English words, and toggles the built-in Chinese prompt rule), `separatorNormalize`, and `bannedPrefixes`—all applied before final grapheme-aware display-width clamping and enforced on `<keep/>` as well.
- **`apiKeyFile` & xAI Grok preset**: key precedence `apiKey` > `apiKeyFile` > `apiKeyEnv`, plus the `xai` preset (`https://api.x.ai/v1`, `grok-4.20-non-reasoning`, `XAI_API_KEY`).
- **Minimal status panel & CLI ops**: zero-dependency dark/light read-only panel (`ui.html`) with pause/resume, test, rename, lock/unlock, and recent 20 activities; wake-token protected `/internal/cli/{status,test,rename,lock}` powering `install-cli.mjs` (`status`, `test`, `logs`, `rename`, `lock`, `unlock`).

### Fixed & Hardened
- **Prefix & format similarity**: `computeTitleSimilarity` preserves symbol prefixes (`C++` vs `C#`, Emoji) and never swallows prefix switches, newly added prefixes, or format-rule fixes under the 0.72 guard; short raw first prompts and plugin-generated short titles are accurately distinguished, and exact-match raw-fallback results record `fallbackChecked`.
- **Fail-closed config & upgrade safety**: malformed JSON, invalid types on routing/credential/excerpt/budget fields, unmigrated legacy `main-model` traces (`provider: "main-model"`, `reminders/`, `main-model-reminders.json`, `lastModel: "main-model"`, or untagged v0.3.x queue items), or a disappeared `config.json` (across persisted queues and Sidecar restarts) pause the plugin and block all model calls (including forced renames and tests). `TitleEngine` and `/api/test` verify single-read config snapshots and target fingerprints before every HTTP attempt.
- **Credential isolation & full-path redaction**: unreadable `apiKeyFile` never falls back to env vars; custom Gemini endpoints do not inherit default `GEMINI_API_KEY`; per-attempt secret snapshots keep old rotated keys redacted; malformed JSON, invalid proxy URLs, embedded URL credentials, short secrets, and invalid config errors (types only) never leak secrets; `cloneRedactedError` preserves read-only `DOMException` timeouts so fallback models still run.
- **Concurrency, budgets & ops hygiene**: per-session revisions plus an in-flight write barrier (`hasInFlightWrite` / `waitForInFlightWrite`) eliminate lock/unlock/rename races across all async windows; unlocking requires boolean `locked`, a live host read with matching conversation ID, and preserves empty baselines (`""`); local pre-send rejections (including WHATWG fetch bad ports, port `0`, bad headers, and malformed proxy auth) mark `noRequestSent` and consume zero budget; LS health probe uses a dedicated 2 s timeout; symlinked CLI invocations resolve `realpathSync`; tail log reading handles LF/CRLF boundaries cleanly and sanitizes terminal control characters; the panel drops stale poll responses and never silently switches selected conversations.

## [0.3.3] - 2026-12-05

### Added
- **Eager MCP tool registration**: Added `_meta: { "antigravity/alwaysLoad": true }` to `set_conversation_title` in `mcp/server.mjs` so Antigravity exposes this single lightweight tool directly while Main-Model mode is active (continuing to return an empty tool list when paused or switched to external APIs).
- **Strict XML structured output protocol**: External API engines now request and validate single-tag `<title>...</title>` (and `<keep/>` in `fallback-only` review mode), stripping control/BiDi characters and rejecting malformed text, truncated thinking output, or upstream plain-text error messages so they failover or retry cleanly.

### Changed
- **First-time direct prompting & unified completion state**: `hooks/pre-invocation-hook.mjs` now prompts untitled or previously unreviewed sessions directly to set a title right away in parallel with tools; separated manual-edit baseline (`lastAutoTitle`) from completion tracking (`autoUpdateCount > 0 || fallbackChecked`) across Sidecar, Hook, and `applyDirectTitle`, and hardened `/api/lock` unlock to fail closed if reading the live host title fails.
- **Pure LLM language handling & transparent rate guards**: Removed local language-guessing regex (`detectDominantLanguage`) and hidden `freezeAfterUserTurns` limit so long evolving chats follow user-configured transparent caps (`maxAutoUpdatesPerSession`, cooldown, hourly/daily budgets); `fallback-only` review rewrites now bypass the 0.72 similarity threshold so word-order translations (e.g., `React Configuration` → `Configuration React`) apply cleanly.
- **MCP protocol & version hygiene**: Centralized Sidecar and MCP versions from `package.json`, negotiated supported MCP protocol versions, started `list_changed` watching after handshake initialization, and returned JSON-RPC `-32602` errors for unknown tools or invalid parameters.

## [0.3.2] - 2026-12-05

### Changed
- **All-language single-pass fallback review**: Replaced fixed script-list heuristics in `fallback-only` mode with a single LLM review pass (`currentTitle` + cleaned transcript capped at 4,000 chars) returning either `KEEP` or a corrected title in any language, then recording `fallbackChecked` so subsequent turns make zero extra calls.
- **Main-model `fallback-only` refinement**: Updated `hooks/pre-invocation-hook.mjs` to issue a direct title-setting reminder and stop injecting on all subsequent turns once `lastAutoTitle` or `fallbackChecked` is recorded.

## [0.3.1] - 2026-12-05

### Changed
- **Universal wrong-language rescue**: Replaced the redundant Chinese-only "Rewrite English auto-titles on Chinese chats" checkbox with built-in cross-script mismatch detection covering Chinese, Japanese, Korean, Cyrillic, and Arabic conversations automatically.

## [0.3.0] - 2026-12-04

### Added
- **Main-Model inline update mode (`main-model`, new default)**: Added `hooks/pre-invocation-hook.mjs` (`PreInvocation` hook) and zero-dependency stdio MCP server `mcp/server.mjs` (`set_conversation_title`, exposed only while enabled in Main-Model mode) backed by Sidecar `POST /internal/set-title`, enabling zero-key, full-context title updates while preserving KV cache prefixes.
- **Vector plugin branding**: Added `assets/logo.svg`, wired `plugin.json` (`author`, `logo`, `keywords`, `suggestedPrompts`), and exposed `/logo.svg` & `/favicon.ico` from the Sidecar.
- **Floating auto-dismissing notifications**: Replaced sticky top feedback banners with a bottom floating toast featuring auto-dismiss, hover-to-pause, and manual dismiss; reserved the top banner strictly for persistent configuration readiness notices.
- **Unified multilingual title length & auto-localized UI**: Replaced separate language counters with a single cross-language `titleLength` (`short` / `medium` / `long`) tier and grapheme-aware display-width clamping; added language-adaptive prompts across all languages and automatic zh/en localization for the Aux Pane UI.
- **Custom context budget & smart model controls**: Added configurable `maxTranscriptChars`, `maxOutputTokens`, and `maxAutoUpdatesPerSession` (blank = unlimited), searchable model comboboxes, and inline masked API Key display with one-click clear.

### Changed
- **Security & reliability hardening**:
  - Scoped saved API keys, env-var references, and custom headers to provider URL origins (preventing credential leakage when switching presets/URLs), required HTTPS for remote endpoints, and disabled automatic redirects.
  - Enforced host `UI_TOKEN` and loopback `Host` checks on Sidecar HTTP routes, caught malformed request URLs cleanly (`400`), restricted sensitive config/state/runtime files to `0600` on POSIX, and redacted internal tokens from `npm run status`.
  - Hardened MCP writes to re-check enablement, engine mode, session update caps, and active conversation verification (via host `_meta` or recent `PreInvocation` host heartbeat), emit `notifications/tools/list_changed` on mode changes, and store per-session reminders without injecting untrusted prior titles into system prompts.
  - Hardened background updates with atomic queue claiming (preserving in-flight tasks across hot reloads), graceful in-flight draining on shutdown, per-HTTP-request budget accounting, total request deadlines with stream-abort handling, session-scoped `.jsonl` transcript confinement, fail-closed pre-write re-verification, and non-evicting user locks.
  - Hardened `install-cli.mjs` so symlink uninstalls only remove the link itself, uninstall waits for Sidecar exit, and `--purge-data` only removes plugin-owned files after strict ownership verification; removed raw PID `process.kill` fallback.
  - Updated `package.json` test script to `node --test` for cross-platform Node 20+ compatibility.
- **Gemini API & prompting**: Switched authentication to official `x-goog-api-key` header, added generation-aware thinking step-down caching, relaxed safety thresholds (`BLOCK_ONLY_HIGH`), filtered non-chat models, updated defaults to `gemini-3.5-flash-lite` + `gemini-3.1-flash-lite`, and added polarity/number-shift protection to similarity deduplication.

### Removed
- Removed the experimental `agy -p` headless CLI engine to eliminate sub-agent tool execution risk and OS command-line length limits.

## [0.2.0] - 2026-12-03

### Added
- Live model list fetching (`/api/models`) across Gemini API and OpenAI-compatible APIs.
- Same-key fallback model support for automatic failover on HTTP `429` / `5xx`.
- Sidecar `/internal/restart` endpoint and Windows lock-safe materialized directory installer (`lib/install-cli.mjs`).
- Zero-dependency proxy auto-detection covering environment variables and Windows system proxy settings.

## [0.1.0] - 2026-12-03

### Added
- Initial release with `Stop` hook queue producer (`hooks/stop-hook.mjs`), Sidecar HTTP server & worker (`sidecars/smart_title/main.mjs`), Aux Pane UI (`ui.html`), official `ConversationService` client, manual-rename lock detection, and Gemini / OpenAI-compatible title generation.
