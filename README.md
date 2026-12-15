<p align="center">
  <img src="./assets/logo.svg" width="72" height="72" alt="Smart Title Logo" />
</p>

<h1 align="center">Smart Title · Antigravity 会话智能标题</h1>

<p align="center">
  在后台按你自己的命名规范，自动给 Google Antigravity 会话起标题并跟随主线更新。
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-0.4.0-2563eb" alt="Version 0.4.0" />
  <img src="https://img.shields.io/badge/node-%3E%3D20.0.0-16a34a" alt="Node.js >= 20" />
  <img src="https://img.shields.io/badge/dependencies-0-0f766e" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/license-MIT-475569" alt="MIT License" />
</p>

<p align="center">
  <strong>简体中文</strong> · <a href="./README.en.md">English</a>
</p>

> 本仓库 Fork 自 [HelloWorldGitHub114/agy-smart-title](https://github.com/HelloWorldGitHub114/agy-smart-title)（MIT），由 [tyler4400](https://github.com/tyler4400) 维护：移除了主模型 MCP 链路，改为纯后台 API 引擎 + 本地文件配置 + 自定义命名规范。

---

## 解决什么问题

- **首轮漏起标题**：首轮网络波动或超时后，标题长期停留在完整的第一句用户输入。
- **标题语种或格式不对**：中文对话被起成英文标题，或不符合你自己的命名约定（如 `前缀｜短标题`）。
- **长对话主题演进**：后半段进入新阶段（方案 → 实现），标题却停在开头；或者反过来，一句顺口追问把标题带跑偏。

## 工作原理

1. 每轮对话正常结束后，`hooks/stop-hook.mjs` 在数毫秒内向本地队列落盘一条事件并唤醒 Sidecar，随即返回 `{}`，不阻塞对话。
2. Sidecar（`sidecars/smart_title/main.mjs`）认领队列任务，检查锁定、冷却、单会话上限与小时/每日预算。
3. 从受信任的 `transcript.jsonl` 读取并清洗对话，按上限打包为 JSON，连同你的命名规范发给 **Gemini API** 或 **OpenAI 兼容 API**。
4. 模型只能返回 `<title>…</title>` 或 `<keep/>`；写回前再次复查最新标题与锁定状态，通过官方 `ConversationService/UpdateConversation` 更新。

主对话零 Token 消耗，所有读写都走 Antigravity 官方公开接口。

## 核心特性

- **自定义命名规范**：`promptFile`（外部 `.md`）或 `customPrompt`（内联）只写业务规则；插件自动包上 XML 输出协议与防 Prompt Injection 声明，用户写不坏解析逻辑。仓库自带 [`prompts/prefix-zh.md`](./prompts/prefix-zh.md) 的 13 前缀 `前缀｜短标题` 模板。
- **防跑偏 `<keep/>`**：`smart-follow` 下已有非首句兜底标题时，会把当前标题一并交给模型；若仍贴合全文主线，模型返回 `<keep/>` 直接跳过，避免顺口追问打乱标题。
- **前缀切换不被吞**：`方案｜…` → `实现｜…` 或首次补上前缀时，不再被 0.72 相似度防抖误判为「差不多」。
- **格式规整与约束**：`stripCjkLatinSpace`（默认开启）去掉中文与英文之间的多余空格并保留英文词间空格；可选 `separatorNormalize` 把半角 `|` 统一为全角 `｜`；可选 `bannedPrefixes` 命中时视为格式无效，自动换备用模型或本轮跳过。
- **安全与护栏**：手动改名自动锁定、写回前双检、冷却与预算上限、远端禁止明文 HTTP 发送密钥、配置文件写坏时自动暂停而不是悄悄回落默认值。
- **全自动代理**：识别 `HTTPS_PROXY` / `HTTP_PROXY` 与 Windows 系统代理，固定直连 `127.0.0.1` / `localhost`。
- **零依赖**：纯 Node.js ESM，零第三方 npm 依赖。

## 安装、更新与卸载

环境要求：**Node.js 20+**。

```bash
# 安装或同步到 ~/.gemini/config/plugins/agy-smart-title（实体目录，自动清理旧版 MCP 遗留并通知旧 Sidecar 重载）
npm run install:local

# 查看安装与运行状态（自动隐藏内部令牌）
npm run status

# 卸载（默认保留配置；连同配置与日志一并删除加 -- --purge-data）
npm run uninstall:local
```

安装后在 Antigravity 右侧辅助栏打开 **Smart Title** 状态面板，或点击 [Smart Title](sidecar://agy-smart-title/smart_title/)；在 [插件管理](customization://agy-smart-title) 中启停插件。

## 配置

所有配置都在插件数据目录的 `config.json` 中手工维护（面板只读展示，仅提供暂停/恢复开关）：

- 默认路径：macOS / Linux `~/.gemini/antigravity/plugin_data/agy-smart-title/config.json`，Windows `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-smart-title\config.json`；
- 优先级：`AGY_SMART_TITLE_DATA_DIR` > 宿主 `PLUGIN_DATA` > 默认目录；
- 完整示例见 [`config.example.json`](./config.example.json)，修改后下一轮对话即生效，无需重启。

| 字段 | 说明 |
| :--- | :--- |
| `provider` | `gemini-api`（默认）或 `openai-compatible` |
| `updateMode` | `smart-follow`（跟随主线，支持 `<keep/>`）或 `fallback-only`（只补救空标题 / 首句兜底 / 首次核验） |
| `language` | `auto` / `zh-CN` / `en`；使用自定义规范且为 `auto` 时，语种交给规范自行约定 |
| `promptFile` | 命名规范 `.md` 文件，支持 `~/`、绝对路径，相对路径按数据目录解析；上限 32 KiB，读取失败时回退 `customPrompt` 或内置规则并在面板提示 |
| `customPrompt` | 内联命名规范，未设 `promptFile` 时生效 |
| `stripCjkLatinSpace` / `separatorNormalize` / `bannedPrefixes` | 中英文去空格（默认 `true`）、半角 `|` 规整（默认 `false`）、禁用前缀列表（默认空） |
| `gemini.*` / `openai.*` | `baseUrl`、`model`、`fallbackModel`、`thinkingMode`，以及 Key 来源 |
| `minIntervalSec`、`maxCallsPerHour`、`maxCallsPerDay`、`maxAutoUpdatesPerSession` | 冷却与预算护栏 |

**API Key 来源优先级**：`apiKey`（明文写在 `config.json`）> `apiKeyFile`（读取文件首个非空行，适合把密钥放在独立文件里）> `apiKeyEnv`（环境变量名）。显式配置了 `apiKeyFile` 但读取失败时不会回落环境变量；`gemini.baseUrl` 改成非 Google 官方地址时，默认的 `GEMINI_API_KEY` 不再自动生效，需显式填写 `apiKeyEnv`。面板与接口只返回脱敏值。

**配置校验**：`config.json` 不是合法 JSON、`provider` 不受支持（含旧版 `main-model`）或 `enabled` 不是布尔值时，插件自动暂停并在面板提示，包括手动重命名在内的一切模型调用都会被拒绝。

**OpenAI 兼容预设参考**（填入 `openai` 段）：

| 服务 | `baseUrl` | 推荐 `model` | `apiKeyEnv` |
| :--- | :--- | :--- | :--- |
| xAI Grok | `https://api.x.ai/v1` | `grok-4.20-non-reasoning` | `XAI_API_KEY` |
| OpenAI | `https://api.openai.com/v1` | `gpt-4.1-nano` | `OPENAI_API_KEY` |
| DeepSeek | `https://api.deepseek.com/v1` | `deepseek-chat` | `DEEPSEEK_API_KEY` |
| OpenRouter | `https://openrouter.ai/api/v1` | `google/gemini-2.5-flash-lite` | `OPENROUTER_API_KEY` |
| Ollama（本机） | `http://127.0.0.1:11434/v1` | `qwen2.5:7b` | 无需 |

## 命令行运维

需要 Antigravity 已启动且 Sidecar 在运行（通过 `sidecar-runtime.json` 里的本地令牌访问）：

```bash
node lib/install-cli.mjs status             # 安装状态 + Sidecar 健康（LS 连通、就绪、命名规范来源、调用统计）
node lib/install-cli.mjs test               # 用示例对话真实调用一次当前引擎（含命名规范），不计入预算
node lib/install-cli.mjs logs [n]           # 查看最近 n 条活动日志（默认 20）
node lib/install-cli.mjs rename <cid>       # 立即重命名指定会话
node lib/install-cli.mjs lock <cid>         # 锁定：不再自动改名
node lib/install-cli.mjs unlock <cid>       # 解锁：以当前标题为新基线
```

## 目录结构

```text
agy-smart-title/
├── assets/logo.svg               # 插件矢量 Logo
├── hooks/stop-hook.mjs           # Stop Hook（后台队列投递）
├── lib/
│   ├── config.mjs                # 配置、Key 解析、命名规范加载与预设
│   ├── conversation-api.mjs      # 官方 ConversationService 本地 RPC 客户端
│   ├── install-cli.mjs           # 安装 / 卸载 / 状态 / 运维 CLI
│   ├── paths.mjs                 # 数据目录、路径归属校验与原子读写
│   ├── providers.mjs             # 提示词组装、XML 协议解析、Gemini 与 OpenAI 兼容引擎
│   ├── proxy-fetch.mjs           # 代理识别、总超时与防跨源跳转
│   ├── state.mjs                 # 会话状态、用户锁、调用预算与活动日志
│   ├── title-engine.mjs          # 标题调度、双检锁定、<keep/> 与前缀感知防抖
│   └── transcript.mjs            # 会话记录解析与预算打包
├── prompts/prefix-zh.md          # 前缀｜短标题 命名规范模板
├── sidecars/smart_title/         # Sidecar 服务、声明与状态面板
├── skills/agy-smart-title/       # 内置助手 Skill
├── test/                         # Node.js 原生离线测试
├── config.example.json           # 配置示例
├── hooks.json                    # Hook 注册清单
└── plugin.json                   # 插件元数据清单
```

## 测试与校验

```bash
npm test                          # 离线单测与集成测试，不消耗外部 API 额度
agy plugin validate . --strict    # 官方 CLI 严格清单校验
```

## 开源协议

[MIT](./LICENSE)
