---
name: agy-smart-title
description: Open the Smart Title status panel, explain how to configure automatic Antigravity conversation titles (Google Gemini API or OpenAI-compatible engines, custom naming rules via promptFile/customPrompt, stripCjkLatinSpace/separatorNormalize/bannedPrefixes, API key sources), pause or resume auto-titling, rename or lock a conversation, or inspect recent title update logs.
---

# Smart Title · 会话智能标题

Smart Title updates Antigravity conversation titles in the background after each turn via **Google Gemini API** or any **OpenAI-compatible API** (zero main-chat token cost).

- **Config file**: `~/.gemini/antigravity/plugin_data/agy-smart-title/config.json` (or `AGY_SMART_TITLE_DATA_DIR` / `PLUGIN_DATA`; template in `config.example.json`). Changes apply on the next turn without restarting.
- **Naming rules**: `promptFile` (`.md`, up to 32 KiB, supports `~/` or data-dir-relative paths; ships with `prompts/prefix-zh.md`) or inline `customPrompt`. The plugin wraps rules with the strict `<title>…</title>` / `<keep/>` XML protocol and injection guard.
- **Format rules**: `stripCjkLatinSpace` (default `true`, removes spaces between Chinese and English while keeping spaces between English words), optional `separatorNormalize` (ASCII `|` → full-width `｜`, also prevents `<keep/>` on titles lacking a separator), and `bannedPrefixes`.
- **API key precedence**: `apiKey` > `apiKeyFile` (first non-empty line) > `apiKeyEnv` (unreadable `apiKeyFile` fails closed instead of falling back to env; default `GEMINI_API_KEY` only applies to the official Google endpoint).

## Open Status Panel / 打开状态面板

Emit this clickable link to open the **Smart Title** read-only status & ops panel (LS connection, readiness, active rules, recent 20 activities, pause/resume, test, rename, lock/unlock) in the right Auxiliary Pane:

- [Smart Title](sidecar://agy-smart-title/smart_title/)

To enable, disable, or inspect the plugin on Antigravity's native Customizations page, emit:

- [Smart Title 插件设置](customization://agy-smart-title)

## CLI / 命令行运维

From the plugin root (requires a running Sidecar):

```bash
node lib/install-cli.mjs status          # install state + Sidecar / LS health
node lib/install-cli.mjs test            # live connectivity test (not counted in budgets)
node lib/install-cli.mjs logs [n]        # recent activity log (default 20)
node lib/install-cli.mjs rename <cid>    # force-rename a conversation now
node lib/install-cli.mjs lock <cid>      # stop auto-renaming
node lib/install-cli.mjs unlock <cid>    # resume with current host title as baseline
```
