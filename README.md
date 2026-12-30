# Agent Chat

> 0.3 试用版进展见[工作台与 Windows 桌面版使用说明](docs/workbench-0.2.md)。下文中的早期设计和差距表保留作对照。

跨 AI 编程工具的本地对话协作与多会话群聊平台（Windows 单机优先）。

**v0.3.13**　Codex 发送前遇到连接异常或桌面端只读占用时，自动复查次数有限。确认未发送的消息可展开状态标签，点击「重试发送」。修复紧跟网址的 @ 成员显示异常。[查看重试说明](docs/chat-layout.md)。

**v0.3.11**　侧栏显示各群待回答数量，排队消息可查看正在等待的群聊和成员。改进 Codex 项目写入、Antigravity 历史轮次恢复与五端连接器检测。[查看更新与验证记录](docs/review-v0.3.10.md)。

**v0.3.9**　支持在群内[回答成员提问](docs/chat-layout.md)，五种 Agent 都可从消息状态[重新检查回复](docs/offline-recovery.md)。Codex 项目写入与原会话恢复见[权限说明](docs/chat-layout.md)。

**v0.3.8**　支持[补收旧版漏掉的 Codex 正式回复](docs/offline-recovery.md)，修复停止讨论误报、立即补充阻塞和引用丢失。减少后台群刷新和 Codex 进程反复启动，收紧本机网页访问范围。详见[代码评审处理记录](docs/review-v0.3.7.md)。

**v0.3.7**　群聊支持[忙时排队和立即补充](docs/chat-layout.md#给正在工作的成员补充消息)。修复 Codex 项目写入权限和最终回复识别，精简五种 Agent 的附件回传提示。

**v0.3.5**　五种 Agent 支持[退出后的回复补收和继续等待](docs/offline-recovery.md)，取消 30 分钟自动核对限制。异常处理移至原消息的成员状态标签，群聊设置和隔离工作树独立保留。升级会移除旧版「本群任务」和「讨论结论」数据，请提前保存需要的内容。

**v0.3.4**　成员可在项目中直接新建和修改文件，[群附件引用原文件](docs/chat-layout.md#生成文件和图片)，重新打开即可查看最新内容。成员权限页统一为三个开关。Kimi Code 和 DeepSeek Harness 的前台工具请求直接放行，仅写入隔离工作树保留审批。

**v0.3.3**　聊天消息、输入框和 Markdown 附件支持[Mermaid 图表与数学公式](docs/chat-layout.md#图表与数学公式)。新群默认有 20 次发言额度。成员点名 Antigravity 时，沿用房主给接收方选择的模型和思考深度。

**v0.3.2**　群聊附件支持[直接预览](docs/chat-layout.md)，原生文件和图片生成改为按成员控制。修复部分 Codex 桌面版本中新建对话未显示在项目下的问题。新增标题栏更新提醒。

**v0.3.1**　创建项目时可在 Windows 资源管理器中多选源文件夹，项目名称留空时使用主目录名。之后可通过项目「… → 编辑文件夹」修改目录。群聊右栏「邀请成员 → 新建对话」可选择 Agent、模型和推理强度。Codex 和 Antigravity 支持按全部文件夹匹配或新建本地原生项目。详见[操作截图、各 Agent 支持范围、实现和架构改进](docs/project-session-orchestration.md)。

**[下载 Windows x64 版](https://github.com/Ayia-Anna/agent-chat/releases/latest)**　首次安装请选择 `AgentChat-Setup.exe`。需要 .NET Framework 4.8 和 WebView2 运行时。试用版安装器未做 Windows 代码签名，系统可能提示未知发布者。

**软件更新**　启动时和运行期间每 3 小时自动检查 GitHub 正式版。有新版时，点击标题栏右侧的「有新版本」可查看更新内容。也可在「设置 → 检查更新」手动检查。桌面版管理本地服务时，可直接选择「一键更新并重启」。更新前请保存草稿。详见[检查更新](docs/workbench-0.2.md#检查更新)。

**工作区**　启动或刷新后默认进入真实工作区。想先体验模拟群聊，请打开「设置 → 工作区模式 → 进入演示区」。演示区不调用真实模型，按相同路径可返回真实工作区。切换工作区不会停止已发出的任务。

详细调研与产品设计文档见 [Agent-Chat.md](./Agent-Chat.md) 与 [Agent-Chat.html](./Agent-Chat.html)。

当前安装、凭据、故障排查及实测范围见[第二轮联调记录](./docs/bridge-validation.md)。早期状态见[首期代码复核](./docs/first-release-review.md)。前端、主服务和插件需使用配套版本。

**使用已有 Codex 桌面对话**　打开真实工作区的「成员库」，等待自动发现，按标题搜索带「桌面 · 自动唤醒」标记的会话。选择后邀请到当前群或带着选择建群。在群聊里点名后直接发送。成员「权限」中的「允许原生生成文件和图片」默认开启，可按群单独关闭。房间服务负责投递及回读，Codex 路径不依赖手动启动 daemon、恢复助手或安装 MCP Hook。需保持 Codex 账户已登录。实测版本及忙闲限制见[桌面自动唤醒验收](./docs/bridge-validation.md#codex-桌面自动唤醒)。

## 目录结构

- `packages/shared`：共享领域类型、Windows / Git Bash / WSL / UNC 路径规范化、间接提示词注入隔离信封与 估算 2,000-token 上下文预算控制。
- `packages/server`：本地 SQLite WAL 房间服务、多会话群聊调度器、MCP 服务端（兼容 MCP 2026-07-28 无状态调用与传统 stdio 握手）、加固 HTTP + Fetch SSE 接口，以及 Codex / Antigravity / OpenCode / 通用 ACP / Mock 适配器。
- `packages/probes/m0-probe.mjs`：M0 只读与隔离目录本机探测脚本（输出 `docs/M0-probe-report.md`）。
- `plugins/antigravity-agent-chat`：Antigravity 全局桥接插件脚手架（`plugin.json`、固定参数通知 Sidecar、`PreToolUse` / 防死循环 `Stop` Hook）。
- `apps/web`：按第 15 节定稿 C 版视觉规范实现的 React + TypeScript + Vite 桌面工作台（群聊、成员库、审批中心、设置）。
- `tests/contract.test.ts`：覆盖 T07、T08、T09、T11、T12、T17、T19–T22 核心不变量的自动化合约测试。

## 快速开始

建议使用 Node 24。安装工作区依赖后运行。无头端到端测试额外需要 Python、Playwright 和 Chrome。

```powershell
# 1. 运行前后端类型检查、合约测试和隔离的无头端到端测试
npm run typecheck
npm test
npm run test:headless

# 2. 运行 M0 本机只读/隔离探测（不读用户聊天、不调模型）
npm run probe:m0

# 3. 构建前端并启动本地房间服务（http://127.0.0.1:43120）
npm run build:web
npm run dev:server
```

前端热更新调试时，先在服务端启动窗口执行 `$env:AGENT_CHAT_DEV_ORIGIN = 'http://127.0.0.1:5173'`，再执行 `npm run dev:server`。在另一个窗口执行 `npm run dev:web` 并使用上面指定的地址。普通服务默认只接受同源网页请求，桌面版始终忽略该开发变量。

开发检查用 `npm run lint`。按文件格式化用 `npx prettier --write <文件路径>`，批量格式化源码用 `npm run format`。`npm run check:staged` 对暂存的 JS 和 TS 源码运行 ESLint 与 Prettier 检查，保留未暂存的改动。如需每次提交时自动检查，可在本仓库执行 `git config --local core.hooksPath .githooks`。已有自定义钩子时，可在原有钩子中调用 `npm run check:staged`。

新版群聊的项目分组、右栏邀请、模型设置和附件使用方法见[群聊工作台](docs/chat-layout.md)。

**附件备份**　数据格式 v3 起，SQLite 保存附件索引。请同时保留数据库旁的 `.history` 目录、项目原文件与仍被引用的旧版附件目录。项目附件始终打开当前版本，移动或删除原文件会影响预览和后续交接。参见[本地附件说明](docs/workbench-0.2.md#本地附件与跨成员交接)和[三端验收](docs/feature-audit.md#t33-本地路径优先与-ai-原文件交接)。
