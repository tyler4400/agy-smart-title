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

> Forked from [HelloWorldGitHub114/agy-smart-title](https://github.com/HelloWorldGitHub114/agy-smart-title) (MIT) and maintained by [tyler4400](https://github.com/tyler4400). This fork drops the main-model MCP path in favor of background API engines, file-based configuration, and custom naming rules.

---

## What It Solves

- **Missing initial titles** when the first title request fails and the raw first prompt is left as the title.
- **Wrong language or format**, e.g. English titles on Chinese chats, or titles that ignore your own convention such as `Prefix｜Short title`.
- **Drifting titles**: long sessions move to a new phase while the title stays frozen, or a single side question hijacks it.

## How It Works

1. After each normal turn, `hooks/stop-hook.mjs` queues an event and wakes the Sidecar within milliseconds, then returns `{}`.
2. The Sidecar claims the job and enforces locks, cooldowns, per-session caps, and hourly/daily budgets.
3. It reads the trusted `transcript.jsonl`, packs a cleaned JSON excerpt, and sends it with your naming rules to the **Gemini API** or any **OpenAI-compatible API**.
4. The model may only answer `<title>…</title>` or `<keep/>`; the Sidecar re-checks the live title and lock state before writing through the official `ConversationService/UpdateConversation`.

## Key Features

- **Custom naming rules** via `promptFile` (external `.md`) or `customPrompt` (inline). The plugin wraps them with the managed XML protocol and prompt-injection guard. A 13-prefix Chinese template ships in [`prompts/prefix-zh.md`](./prompts/prefix-zh.md).
- **`<keep/>` in `smart-follow`**: when a non-placeholder title exists, it is sent along so the model can keep it if it still matches the main thread.
- **Prefix switches are never swallowed** by the 0.72 similarity guard (`方案｜…` → `实现｜…`, or adding a missing prefix).
- **Format rules**: `stripCjkLatinSpace` (enabled by default) removes spaces between Chinese and English while keeping spaces between English words; optional `separatorNormalize` and `bannedPrefixes` (banned results fall back to the backup model or skip the turn).
- **Guardrails**: manual-rename locking, double-checked writes, budgets, HTTPS-only remote keys, and auto-pause when `config.json` is malformed.
- **Zero dependencies**, pure Node.js ESM.

## Install

```bash
npm run install:local     # copy-install to ~/.gemini/config/plugins/agy-smart-title
npm run status            # show install/runtime status (tokens hidden)
npm run uninstall:local   # add -- --purge-data to also delete config and logs
```

Open the **Smart Title** status panel from the Auxiliary Pane, or use [Smart Title](sidecar://agy-smart-title/smart_title/).

## Configuration

Everything lives in `config.json` inside the plugin data directory (`~/.gemini/antigravity/plugin_data/agy-smart-title/` by default; overridable via `AGY_SMART_TITLE_DATA_DIR` or the host `PLUGIN_DATA`). The panel is read-only apart from a pause/resume switch. See [`config.example.json`](./config.example.json); changes apply on the next turn.

API key precedence: `apiKey` (plain text in `config.json`) > `apiKeyFile` (first non-empty line of a file) > `apiKeyEnv` (environment variable name). An explicitly configured but unreadable `apiKeyFile` never falls back to the environment, and the default `GEMINI_API_KEY` only applies to the official Google endpoint. A malformed `config.json`, an unsupported `provider` (including the legacy `main-model`), or a non-boolean `enabled` pauses the plugin and blocks all model calls.

OpenAI-compatible presets: xAI Grok (`https://api.x.ai/v1`, `grok-4.20-non-reasoning`, `XAI_API_KEY`), OpenAI, DeepSeek, OpenRouter, and local Ollama.

## CLI Operations

Requires a running Sidecar (uses the local token in `sidecar-runtime.json`):

```bash
node lib/install-cli.mjs status          # install state + Sidecar health (LS connection, readiness, rules, budget)
node lib/install-cli.mjs test            # one real call with a sample chat (not counted in budgets)
node lib/install-cli.mjs logs [n]        # recent activity log
node lib/install-cli.mjs rename <cid>    # rename a conversation now
node lib/install-cli.mjs lock <cid>      # stop auto-renaming it
node lib/install-cli.mjs unlock <cid>    # resume with the current title as baseline
```

## Tests

```bash
npm test
agy plugin validate . --strict
```

## License

[MIT](./LICENSE)
