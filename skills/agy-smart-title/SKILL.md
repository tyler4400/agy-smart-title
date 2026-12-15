---
name: agy-smart-title
description: Open the Smart Title status panel, explain how to configure automatic Antigravity conversation titles (Google Gemini API or OpenAI-compatible engines, custom naming rules via promptFile/customPrompt, API key sources), pause or resume auto-titling, rename or lock a conversation, or inspect recent title update logs.
---

# Smart Title · 会话智能标题

Smart Title updates Antigravity conversation titles in the background after each turn, using **Google Gemini API** or any **OpenAI-compatible API**. Settings live in the plugin data directory's `config.json` (default `~/.gemini/antigravity/plugin_data/agy-smart-title/config.json`); naming rules come from `promptFile` (a `.md` file) or `customPrompt`. See `config.example.json` and `prompts/prefix-zh.md` in the plugin root.

本插件在每轮对话结束后于后台调用 **Gemini API** 或 **OpenAI 兼容 API** 更新会话标题；所有配置在插件数据目录的 `config.json` 中维护，命名规范来自 `promptFile`（`.md` 文件）或 `customPrompt`。

## Open Status Panel / 打开状态面板

Emit this clickable link to open the **Smart Title** status panel (connection, readiness, active rules, recent logs, pause/resume, test, rename, lock) in the right Auxiliary Pane:

- [Smart Title](sidecar://agy-smart-title/smart_title/)

To enable, disable, or inspect the plugin on Antigravity's native Customizations page, emit:

- [Smart Title 插件设置](customization://agy-smart-title)

## CLI / 命令行

From the plugin root (requires a running Sidecar): `node lib/install-cli.mjs <test | logs [n] | rename <cid> | lock <cid> | unlock <cid> | status>`.
