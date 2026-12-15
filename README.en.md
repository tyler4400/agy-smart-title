<p align="center">
  <img src="./assets/logo.svg" width="72" height="72" alt="Smart Title Logo" />
</p>

<h1 align="center">Smart Title for Google Antigravity</h1>

<p align="center">
  Background conversation titles for Google Antigravity that follow your own naming rules and track the main thread.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-0.4.0-2563eb" alt="Version 0.4.0" />
  <img src="https://img.shields.io/badge/node-%3E%3D20.0.0-16a34a" alt="Node.js >= 20" />
  <img src="https://img.shields.io/badge/dependencies-0-0f766e" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/license-MIT-475569" alt="MIT License" />
</p>

<p align="center">
  <a href="./README.md">简体中文</a> · <strong>English</strong>
</p>

> Forked from [HelloWorldGitHub114/agy-smart-title](https://github.com/HelloWorldGitHub114/agy-smart-title) (MIT) and maintained by [tyler4400](https://github.com/tyler4400). Version 0.4.0 removes the main-model MCP and `PreInvocation` path in favor of **background API engines, file-based configuration, custom naming rules, and a minimal read-only status panel**.

---

## What It Solves

- **Missing initial titles**: when the initial title request fails or times out, Antigravity leaves the raw first prompt as the title.
- **Wrong language or format**: non-English chats receive English titles, or titles miss your own structure (such as `Prefix｜Short title`) or insert unwanted spaces between Chinese and English words.
- **Drifting or frozen titles**: long sessions transition from design to implementation while the title stays frozen, or a brief side question hijacks an accurate title.

## How It Works

1. After each normal turn, `hooks/stop-hook.mjs` writes a queue item (recording whether `config.json` existed) into the plugin data directory's `queue/`, wakes the Sidecar, and returns `{}` in milliseconds.
2. The Sidecar (`sidecars/smart_title/main.mjs`) atomically claims queued jobs and enforces configuration validity, manual locks, cooldowns, per-session caps, and hourly/daily budgets.
3. It reads and cleans the trusted `transcript.jsonl`, packs a bounded JSON excerpt, wraps your naming rules inside `<naming_rules>` with the plugin-managed XML protocol and prompt-injection guard, and calls **Google Gemini API** or any **OpenAI-compatible API**.
4. The model may only return `<title>…</title>` or `<keep/>`. After format rules, banned-prefix checks, and final display-width clamping, the Sidecar re-verifies the live title, config, and lock state before writing through the official `ConversationService/UpdateConversation`.

Zero main-chat tokens are consumed, and all title reads/writes go through Antigravity's official public API.

## Key Features

- **Custom naming rules decoupled from output protocol**: provide your rules via `promptFile` (external `.md`, 32 KiB limit) or `customPrompt` (inline). The plugin owns the strict `<title>…</title>` / `<keep/>` XML shell and injection guard. A 13-prefix Chinese template ships in [`prompts/prefix-zh.md`](./prompts/prefix-zh.md).
- **`<keep/>` drift protection with strict compliance guards**:
  - In `smart-follow`, an existing compliant title is sent inside the untrusted JSON payload so the model can return `<keep/>` when it still fits the main thread.
  - `<keep/>` is disallowed whenever the existing title is a raw first-message fallback (including short prompts), hits `bannedPrefixes`, lacks `|`/`｜` while `separatorNormalize` is enabled, or is an unprefixed host title on a session's first run with custom rules—preventing lightweight non-thinking models from rubber-stamping non-compliant host titles.
- **Prefix switches are never swallowed**: switching prefixes (`方案｜…` → `实现｜…`, `C++｜…` → `C#｜…`, `🔍｜…` → `🚀｜…`), adding a missing prefix, or fixing format violations bypasses the 0.72 similarity guard.
- **Deterministic format rules**:
  - `stripCjkLatinSpace` (default `true`): removes spaces between Chinese and English/English-led tokens (`fetch failed`, `C++`, `v0.4.0`, `.md`) while keeping spaces between English words; when set to `false`, the built-in Chinese prompt also omits this rule.
  - `separatorNormalize` (default `false`): normalizes ASCII `|` and surrounding spaces to full-width `｜`.
  - `bannedPrefixes` (default `[]`): treats banned prefixes as invalid format and falls back to the backup model or skips; applies to `<keep/>` as well.
  - Format normalization runs **before** final grapheme-aware display-width clamping (`short` 40 / `medium` 68 / `long` 100 cols).
- **Fail-closed safety & concurrency guardrails**:
  - **Config safety**: malformed JSON, invalid types on routing/credential/excerpt/budget fields, unmigrated legacy `main-model` traces, or a disappeared `config.json` (including across Sidecar restarts via persisted queues) pauses the plugin and blocks all model calls—including manual forced renames.
  - **Credential isolation & redaction**: unreadable `apiKeyFile` never falls back to env vars; custom Gemini gateways do not inherit default `GEMINI_API_KEY`; remote endpoints require HTTPS without embedded credentials or cross-origin redirects; secrets are snapshotted per attempt (protecting key rotation) and config errors report types only, never raw values.
  - **Accurate budgets & lock serialization**: local pre-send rejections (missing key file, invalid URL/proxy, non-loopback HTTP, WHATWG fetch bad ports, bad headers) never consume budget; per-session revisions and an in-flight write barrier eliminate concurrent lock/unlock/rename races, and unlocking an untitled chat establishes an empty baseline protected against manual edits.
- **Automatic proxy detection & zero dependencies**: honors `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY` and Windows system proxy settings while keeping loopback direct; pure Node.js 20+ ESM with zero npm dependencies.

---

## Quick Start

Requires **Node.js >= 20.0.0**.

```bash
# 1. Copy-install to ~/.gemini/config/plugins/agy-smart-title
#    (cleans up legacy MCP / PreInvocation files and reloads any running Sidecar)
npm run install:local

# 2. Copy the example config and configure your API key source
mkdir -p ~/.gemini/antigravity/plugin_data/agy-smart-title
cp config.example.json ~/.gemini/antigravity/plugin_data/agy-smart-title/config.json
chmod 600 ~/.gemini/antigravity/plugin_data/agy-smart-title/config.json

# 3. Verify install + Sidecar health and run a live connectivity test (not billed to budgets)
npm run status
npm run title:test
```

Open **Smart Title** in Antigravity's Auxiliary Pane (or click [Smart Title](sidecar://agy-smart-title/smart_title/) / [Plugin Settings](customization://agy-smart-title)). To uninstall: `npm run uninstall:local` (append `-- --purge-data` to also remove config and logs).

---

## Configuration (`config.json`)

All configuration lives in `config.json` inside the plugin data directory (`AGY_SMART_TITLE_DATA_DIR` > host `PLUGIN_DATA` > `~/.gemini/antigravity/plugin_data/agy-smart-title/` on macOS/Linux or `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-smart-title\` on Windows). Changes take effect on the next turn without restarting. See [`config.example.json`](./config.example.json).

| Field | Default | Description |
| :--- | :--- | :--- |
| `enabled` | `true` | Master toggle; the panel pause/resume button updates only this field |
| `provider` | `"gemini-api"` | `"gemini-api"` or `"openai-compatible"` |
| `updateMode` | `"smart-follow"` | `"smart-follow"` (tracks main thread with `<keep/>`) or `"fallback-only"` (missing/placeholder/one-shot review) |
| `language` | `"auto"` | `"auto"` / `"zh-CN"` / `"en"` |
| `titleLength` | `"medium"` | `"short"` (40 cols) / `"medium"` (68 cols) / `"long"` (100 cols) |
| `includeAssistantReply` | `true` | Include assistant replies in the transcript excerpt |
| `promptFile` | `""` | External Markdown rules path (`~/`, absolute, or data-dir-relative; 32 KiB max) |
| `customPrompt` | `""` | Inline naming rules when `promptFile` is unset |
| `stripCjkLatinSpace` | `true` | Remove spaces between Chinese and English while keeping spaces between English words |
| `separatorNormalize` | `false` | Normalize `|` to `｜` and disallow `<keep/>` on titles lacking a separator |
| `bannedPrefixes` | `[]` | Disallowed prefixes before `｜` (up to 50 entries) |
| `maxTranscriptChars` | `16000` | Excerpt character cap (`0` = unlimited, max `500000`) |
| `maxOutputTokens` | `0` | Output token cap (`0` = omit field for reasoning models) |
| `minIntervalSec` | `120` | Minimum seconds between automatic updates per session (`15`–`3600`) |
| `maxAutoUpdatesPerSession` | `0` | Per-session auto-update cap (`0` = unlimited, max `100`) |
| `maxCallsPerHour` / `maxCallsPerDay` | `30` / `150` | Global hourly / daily model-call budgets |
| `timeoutMs` | `60000` | Per-request timeout in milliseconds (`5000`–`180000`) |
| `proxyMode` / `proxyUrl` | `"auto"` / `""` | `"auto"` / `"direct"` / `"custom"` (`http://` or `https://`) |
| `gemini.*` | — | `baseUrl`, `model` (`gemini-3.5-flash-lite`), `fallbackModel` (`gemini-3.1-flash-lite`), `apiKey`, `apiKeyFile`, `apiKeyEnv` (`GEMINI_API_KEY` on official origin only), `thinkingMode` (`off`) |
| `openai.*` | — | `baseUrl`, `model`, `fallbackModel`, `apiKey`, `apiKeyFile`, `apiKeyEnv`, `thinkingMode` (`default`), `extraHeaders` |

**API key precedence**: `apiKey` > `apiKeyFile` (first non-empty line, 4 KiB max) > `apiKeyEnv`. An explicitly configured but unreadable `apiKeyFile` never falls back to env vars, and default `GEMINI_API_KEY` applies only to `https://generativelanguage.googleapis.com`.

**OpenAI-compatible presets**:

| Provider | `baseUrl` | Suggested `model` | `apiKeyEnv` |
| :--- | :--- | :--- | :--- |
| xAI Grok | `https://api.x.ai/v1` | `grok-4.20-non-reasoning` | `XAI_API_KEY` |
| OpenAI | `https://api.openai.com/v1` | `gpt-4.1-nano` | `OPENAI_API_KEY` |
| DeepSeek | `https://api.deepseek.com/v1` | `deepseek-chat` | `DEEPSEEK_API_KEY` |
| OpenRouter | `https://openrouter.ai/api/v1` | `google/gemini-2.5-flash-lite` | `OPENROUTER_API_KEY` |
| SiliconFlow | `https://api.siliconflow.cn/v1` | `Qwen/Qwen2.5-7B-Instruct` | `SILICONFLOW_API_KEY` |
| Ollama (local) | `http://127.0.0.1:11434/v1` | `qwen2.5:7b` | None |

**Upgrading from ≤ v0.3.x**: `install:local` removes obsolete MCP and `PreInvocation` files. If legacy `main-model` traces or untagged v0.3.x queue items exist without an explicit `provider` in `config.json`, the plugin pauses with a migration notice instead of silently sending transcripts to an external API.

---

## CLI Operations

Requires a running Sidecar (authenticates via the local `wakeToken` in `sidecar-runtime.json`; works with both copy and `--link` installs):

```bash
node lib/install-cli.mjs status          # install state + Sidecar health (LS reachability, readiness, rules, budget)
node lib/install-cli.mjs test            # live connectivity test with a sample chat (not counted in budgets)
node lib/install-cli.mjs logs [n]        # recent activity log (default 20, tail-read and terminal-sanitized)
node lib/install-cli.mjs rename <cid>    # rename now (exits non-zero unless a new title was written)
node lib/install-cli.mjs lock <cid>      # stop auto-renaming
node lib/install-cli.mjs unlock <cid>    # resume with the current host title as baseline
```

---

## Directory Layout

```text
agy-smart-title/
├── assets/logo.svg               # Plugin vector logo
├── hooks/stop-hook.mjs           # Non-blocking Stop hook queue producer
├── lib/
│   ├── config.mjs                # Config loading, strict validation, keys, rules, fingerprints, redaction
│   ├── conversation-api.mjs      # Official ConversationService RPC client
│   ├── install-cli.mjs           # Install / upgrade cleanup / uninstall / status & ops CLI
│   ├── paths.mjs                 # Data paths, confinement, atomic I/O, legacy queue detection
│   ├── providers.mjs             # Prompt assembly, format rules, XML parser, redaction, engines
│   ├── proxy-fetch.mjs           # Proxy resolution, pre-send validation, bad-port guard, timeouts
│   ├── state.mjs                 # Session state, revision tracking, user locks, budgets, tail log reader
│   ├── title-engine.mjs          # Orchestrator, write barrier, concurrency guards, <keep/> & similarity
│   └── transcript.mjs            # Transcript parsing & budgeted JSON packing
├── prompts/prefix-zh.md          # 13-prefix Chinese naming rules template
├── sidecars/smart_title/         # Sidecar server, manifest, minimal status panel
├── skills/agy-smart-title/       # Built-in helper skill
├── test/                         # Zero-dependency Node.js offline tests
├── config.example.json           # Full configuration example
├── hooks.json                    # Stop hook manifest
└── plugin.json                   # Plugin metadata manifest
```

## Tests & Validation

```bash
npm test
agy plugin validate . --strict
```

## License

[MIT](./LICENSE)
