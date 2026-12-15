<p align="center">
  <img src="./assets/logo.svg" width="72" height="72" alt="Smart Title Logo" />
</p>

<h1 align="center">Smart Title · Antigravity 会话智能标题</h1>

<p align="center">
  按你自己的命名规范，在后台自动为 Google Antigravity 会话起标题并跟随主线更新。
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

> 本仓库 Fork 自 [HelloWorldGitHub114/agy-smart-title](https://github.com/HelloWorldGitHub114/agy-smart-title)（MIT），由 [tyler4400](https://github.com/tyler4400) 维护。v0.4.0 彻底移除了主模型 MCP 与 `PreInvocation` 链路，重构为**纯后台 API 引擎 + 本地文件配置 + 自定义命名规范 + 极简只读状态面板**。

---

## 解决什么问题

- **首轮漏起标题**：首轮遇到网络波动或超时后，侧边栏标题长期停留在完整的第一句用户输入。
- **语种或格式不对**：中文对话被起成英文标题，或者缺少团队/个人约定的前缀结构（如 `前缀｜短标题`）、中英文之间夹杂多余空格。
- **长对话标题失真**：会话从「讨论方案」进入「动手实现」后标题却停留在开头；或者反过来，一句顺口追问把原本准确的主线标题带跑偏。

## 工作原理

1. 每轮对话正常结束后，`hooks/stop-hook.mjs` 在数毫秒内向插件数据目录的 `queue/` 落盘一条事件（并记录入队时是否存在 `config.json`）后唤醒 Sidecar，随即返回 `{}`，零阻塞。
2. Sidecar（`sidecars/smart_title/main.mjs`）以原子重命名认领队列任务，串行执行：复查配置有效性、用户手动锁、冷却时间、单会话上限与小时/每日预算。
3. 从受信任的 `transcript.jsonl` 解析并清洗对话，按字数预算打包为结构化 JSON，连同你的命名规范（包裹在 `<naming_rules>` 中，由插件统一拼接 XML 协议与防注入声明）发给 **Google Gemini API** 或 **OpenAI 兼容 API**。
4. 模型只允许返回严格单标签 `<title>…</title>` 或 `<keep/>`。经过格式规整、禁用前缀校验与最终显示宽度截断后，写回前再次复查宿主最新标题、配置与并发锁定状态，最终通过官方公开 `ConversationService/UpdateConversation` 更新标题。

主对话 **零 Token 消耗**，所有标题读写均通过 Antigravity 官方公开接口完成。

## 核心特性

- **自定义命名规范与协议解耦**：通过 `promptFile`（外部 `.md`，上限 32 KiB）或 `customPrompt`（内联）只写业务命名规则；插件托管角色、`<title>`/`<keep/>` XML 协议与防 Prompt Injection 声明，规则写不坏解析逻辑。内置 [`prompts/prefix-zh.md`](./prompts/prefix-zh.md)（13 前缀互斥 `前缀｜短标题` 模板）。
- **防跑偏 `<keep/>` 与严格防偷懒边界**：
  - `smart-follow` 下，当会话已有合规的非兜底标题时，把 `currentTitle` 放入不可信 JSON 载荷传给模型；若仍贴合全文主线，模型返回 `<keep/>` 跳过更新。
  - 当现有标题属于首句兜底（含短首句）、命中禁用前缀、开启了 `separatorNormalize` 却缺少 `|`/`｜` 分隔符，或启用自定义规范且首次尚未由插件起名、宿主标题无分隔符时，自动禁止 `<keep/>`，确保轻量非思考模型不会偷懒放行不合规的宿主标题。
- **前缀切换不被相似度防抖吞掉**：`方案｜…` → `实现｜…`、符号型前缀切换（如 `C++｜…` → `C#｜…`、`🔍｜…` → `🚀｜…`）、首次补上前缀，以及旧标题存在格式不规范（半角 `|`、中英文多余空格、禁用前缀）时，均绕过 0.72 相似度阈值。
- **格式规整与约束**：
  - `stripCjkLatinSpace`（默认 `true`）：去掉中文与英文/英文标识（如 `fetch failed`、`C++`、`v0.4.0`、`.md`）之间的多余空格，同时保留英文词间空格；关闭时内置中文提示词也同步取消该要求。
  - `separatorNormalize`（默认 `false`）：把半角 `|` 统一为全角 `｜` 并去掉两侧空格。
  - `bannedPrefixes`（默认 `[]`）：`前缀｜标题` 的前缀命中禁用列表时视为格式无效，自动切备用模型或本轮跳过；`<keep/>` 同样受格式规则约束。
  - 先执行格式规整，再按最终显示列宽（`short` 40 / `medium` 68 / `long` 100 列，按完整字形簇计算）截断，避免先截断再去空格把末尾字切残。
- **全链路安全与并发护栏**：
  - **配置 fail-closed**：`config.json` 损坏、关键路由/凭据/摘录/预算字段类型非法、存在未迁移的旧版 `main-model` 痕迹或已存在的 `config.json` 消失（含重启后消费持久化队列）时，插件自动暂停并在面板报错，拒绝一切模型调用（包括手动强制重命名）。
  - **凭据隔离与全路径脱敏**：`apiKeyFile` 读取失败绝不静默回落环境变量；自定义 Gemini 网关不继承默认 `GEMINI_API_KEY`；远端禁止明文 HTTP 与 URL 内嵌凭据、禁止跨源重定向；请求前快照凭据（密钥轮换仍脱敏旧密钥），错误与公开状态采用字段白名单与类型级提示。
  - **准确预算与并发锁保护**：本地校验失败（Key 文件缺失、坏地址、非本机 HTTP、无效代理、Node fetch 受限端口、非法请求头）均标 `noRequestSent` 不扣预算；会话 revision + 在途写回屏障彻底消除「解锁 / 锁定 / 强制重命名 / 自动任务」并发覆盖与误锁，空标题解锁建立空基线同样受手改保护。
- **全自动代理与零依赖**：自动识别 `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY` 与 Windows 系统代理，固定直连回环地址；纯 Node.js 20+ ESM，零第三方 npm 依赖。

---

## 快速上手

环境要求：**Node.js >= 20.0.0**。

### 1. 安装插件

```bash
# 实体目录同步安装到 ~/.gemini/config/plugins/agy-smart-title
# 自动清理旧版 MCP / PreInvocation 遗留文件，并通知运行中的旧 Sidecar 优雅重载
npm run install:local
```

### 2. 创建配置文件

复制配置模板到插件数据目录并填入你的 API Key 来源（推荐使用独立 Key 文件 `apiKeyFile` 或环境变量，避免把明文密钥写进 `config.json`）：

```bash
mkdir -p ~/.gemini/antigravity/plugin_data/agy-smart-title
cp config.example.json ~/.gemini/antigravity/plugin_data/agy-smart-title/config.json
chmod 600 ~/.gemini/antigravity/plugin_data/agy-smart-title/config.json
```

> 默认数据目录：macOS / Linux 为 `~/.gemini/antigravity/plugin_data/agy-smart-title/`，Windows 为 `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-smart-title\`。解析优先级：`AGY_SMART_TITLE_DATA_DIR` > 宿主 `PLUGIN_DATA` > 默认目录。

### 3. 自检与冒烟测试

```bash
# 检查安装状态与 Sidecar 健康（LS 真实可达性、就绪状态、生效命名规范、今日调用数）
npm run status

# 用示例对话真实调用一次当前引擎（含命名规范与格式规整），不计入每日预算
npm run title:test
```

在 Antigravity 右侧辅助栏打开 **Smart Title** 极简状态面板（只读展示配置与最近 20 条日志，提供暂停/恢复、测试连通、立即重命名、锁定/解锁），或点击 [Smart Title](sidecar://agy-smart-title/smart_title/) / [插件管理](customization://agy-smart-title)。

### 4. 卸载

```bash
# 卸载插件目录（默认保留 config.json 与日志）
npm run uninstall:local

# 连同插件配置、状态与日志一并清理
npm run uninstall:local -- --purge-data
```

---

## 配置参考（`config.json`）

全部配置在 `config.json` 中手工维护，修改后下一轮对话自动生效，无需重启 Sidecar。完整示例见 [`config.example.json`](./config.example.json)。

| 字段 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `enabled` | `true` | 总开关；面板「暂停/恢复」仅改写此字段，保留其他手写内容 |
| `provider` | `"gemini-api"` | 引擎类型：`"gemini-api"` 或 `"openai-compatible"` |
| `updateMode` | `"smart-follow"` | `"smart-follow"`（跟随全文主线，支持 `<keep/>`）或 `"fallback-only"`（仅补救空标题 / 首句兜底 / 首次核验） |
| `language` | `"auto"` | `"auto"` / `"zh-CN"` / `"en"`；使用自定义规范且为 `"auto"` 时语种由规范决定 |
| `titleLength` | `"medium"` | 标题长度档与最终显示列宽上限：`"short"`（40 列）/ `"medium"`（68 列）/ `"long"`（100 列） |
| `includeAssistantReply` | `true` | 发给标题模型的摘录是否包含助手回复 |
| `promptFile` | `""` | 自定义命名规范 `.md` 路径（支持 `~/`、绝对路径或相对数据目录；上限 32 KiB；失败回退并告警） |
| `customPrompt` | `""` | 内联命名规范，未设置 `promptFile` 时生效 |
| `stripCjkLatinSpace` | `true` | 去掉中文与英文/英文标识之间多余空格，保留英文单词间空格 |
| `separatorNormalize` | `false` | 把半角 `|` 统一为全角 `｜` 并去掉两侧空格；开启后缺少分隔符的旧标题禁止 `<keep/>` |
| `bannedPrefixes` | `[]` | 禁用前缀数组（最多 50 项）；命中时视为格式无效并尝试备用模型或跳过 |
| `maxTranscriptChars` | `16000` | 对话摘录最大字符数（`0` 表示不限制，上限 `500000`） |
| `maxOutputTokens` | `0` | 输出 Token 上限（`0` 表示不传该字段，兼容思考模型） |
| `minIntervalSec` | `120` | 同一会话两次自动更新的最小间隔秒数（`15`–`3600`） |
| `maxAutoUpdatesPerSession` | `0` | 单会话自动更新次数上限（`0` 表示不限制，上限 `100`） |
| `maxCallsPerHour` / `maxCallsPerDay` | `30` / `150` | 全局每小时 / 每日模型调用预算硬上限 |
| `timeoutMs` | `60000` | 单次模型请求超时毫秒数（`5000`–`180000`） |
| `proxyMode` / `proxyUrl` | `"auto"` / `""` | `"auto"`（环境变量 + Windows 系统代理）/ `"direct"` / `"custom"`（须 `http://` 或 `https://`） |
| `gemini.*` | 见下 | `baseUrl`、`model`（默认 `gemini-3.5-flash-lite`）、`fallbackModel`（默认 `gemini-3.1-flash-lite`）、`apiKey`、`apiKeyFile`、`apiKeyEnv`（仅官方地址默认 `GEMINI_API_KEY`）、`thinkingMode`（默认 `off`） |
| `openai.*` | 见下 | `baseUrl`、`model`、`fallbackModel`、`apiKey`、`apiKeyFile`、`apiKeyEnv`、`thinkingMode`（默认 `default`）、`extraHeaders` |

### API Key 优先级与隔离规则

1. `apiKey`（明文写在 `config.json` 中）
2. `apiKeyFile`（读取文件首个非空行，上限 4 KiB，支持 `~/` 与相对路径）
3. `apiKeyEnv`（读取同名环境变量）

- 显式填写了 `apiKeyFile` 但文件不存在、为空或不可读时，**直接报错并停止发送**，不会静默回落环境变量。
- `gemini.baseUrl` 改成非 Google 官方地址（`https://generativelanguage.googleapis.com`）时，不再默认继承 `GEMINI_API_KEY`，必须显式配置 `apiKey` / `apiKeyFile` / `apiKeyEnv`。

### OpenAI 兼容服务预设参考

| 服务 | `baseUrl` | 推荐 `model` | `apiKeyEnv` |
| :--- | :--- | :--- | :--- |
| xAI Grok | `https://api.x.ai/v1` | `grok-4.20-non-reasoning` | `XAI_API_KEY` |
| OpenAI | `https://api.openai.com/v1` | `gpt-4.1-nano` | `OPENAI_API_KEY` |
| DeepSeek | `https://api.deepseek.com/v1` | `deepseek-chat` | `DEEPSEEK_API_KEY` |
| OpenRouter | `https://openrouter.ai/api/v1` | `google/gemini-2.5-flash-lite` | `OPENROUTER_API_KEY` |
| 硅基流动 | `https://api.siliconflow.cn/v1` | `Qwen/Qwen2.5-7B-Instruct` | `SILICONFLOW_API_KEY` |
| Ollama（本机） | `http://127.0.0.1:11434/v1` | `qwen2.5:7b` | 无需 |

### 从旧版（≤ v0.3.x）升级说明

- `npm run install:local` 会自动清理插件安装目录里遗留的 `mcp_config.json`、`mcp/` 与 `hooks/pre-invocation-hook.mjs`。
- 若数据目录存在旧版 `main-model` 痕迹（`provider: "main-model"`、`reminders/`、`main-model-reminders.json`、`state.json` 含 `lastModel: "main-model"`，或无 `hadConfigFile` 标记的旧版队列项），且 `config.json` 未显式指定新 `provider`，插件会自动暂停并提示迁移，绝不会在不知情下把会话外发到默认外部接口。确认后在 `config.json` 中显式写入 `"provider": "gemini-api"` 或 `"openai-compatible"` 即可恢复。

---

## 命令行运维

需要 Antigravity 已启动且 Sidecar 运行中（通过 `sidecar-runtime.json` 中的本地 `wakeToken` 访问 `/internal/cli/*`，不接触 LS 凭据；兼容 `--link` 符号链接安装路径）：

```bash
node lib/install-cli.mjs status             # 安装状态 + Sidecar 健康（LS 连通、就绪、规范来源、预算）
node lib/install-cli.mjs test               # 真实调用一次当前引擎测试连通（不计入预算）
node lib/install-cli.mjs logs [n]           # 查看最近 n 条活动日志（默认 20，尾部读取并清洗控制字符）
node lib/install-cli.mjs rename <cid>       # 立即重命名指定会话（未写回新标题时退出码非 0）
node lib/install-cli.mjs lock <cid>         # 锁定：不再自动改名
node lib/install-cli.mjs unlock <cid>       # 解锁：同步最新宿主标题作为新基线
```

也可用 `npm run status`、`npm run logs`、`npm run title:test` 快捷调用。

---

## 目录结构

```text
agy-smart-title/
├── assets/logo.svg               # 插件矢量 Logo
├── hooks/stop-hook.mjs           # Stop Hook（毫秒级队列投递与配置存在标记）
├── lib/
│   ├── config.mjs                # 配置加载、严格校验、Key 解析、规范加载、目标指纹与脱敏
│   ├── conversation-api.mjs      # 官方 ConversationService 本地 RPC 客户端（支持独立探测超时）
│   ├── install-cli.mjs           # 跨平台安装 / 升级清理 / 卸载 / 状态与运维 CLI
│   ├── paths.mjs                 # 数据目录、路径归属校验、原子读写与队列兼容判定
│   ├── providers.mjs             # 提示词组装、格式规整、XML 解析、凭据脱敏与双引擎实现
│   ├── proxy-fetch.mjs           # 代理识别、受限端口/发网前校验、总超时与防跨源跳转
│   ├── state.mjs                 # 会话状态、revision 追踪、永久用户锁、预算账本与尾部日志读取
│   ├── title-engine.mjs          # 标题调度、写回屏障、并发保护、<keep/> 边界与前缀感知防抖
│   └── transcript.mjs            # 会话记录解析与严格预算打包
├── prompts/prefix-zh.md          # 13 前缀「前缀｜短标题」中文命名规范模板
├── sidecars/smart_title/
│   ├── main.mjs                  # Sidecar HTTP 服务、双令牌鉴权、队列消费者与 CLI 端点
│   ├── sidecar.json              # Sidecar 声明与 Aux Pane 视图配置
│   └── ui.html                   # 零依赖自适应深浅色极简状态面板
├── skills/agy-smart-title/       # 内置助手 Skill
├── test/                         # Node.js 原生离线单测与集成测试
├── config.example.json           # 完整配置模板
├── hooks.json                    # Stop Hook 注册清单
└── plugin.json                   # 插件元数据清单
```

## 测试与校验

```bash
npm test                          # 离线单测与集成测试（不消耗任何外部 API 额度）
agy plugin validate . --strict    # 官方 Antigravity CLI 严格清单校验
```

## 开源协议

[MIT](./LICENSE)
