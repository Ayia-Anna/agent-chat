# Agent Chat 第二轮联调记录

## Codex 桌面自动唤醒

2026-12-25 更新，Windows，Codex CLI 0.180.0-alpha.5.1。下方三方测试中使用的单次恢复助手和手动配置 Hook 属于历史方案。新投递由本机房间服务按需拉起私有 stdio App Server，调用结束自动回收。无需改动全局配置，无需额外常驻进程。

1. 切换到真实工作区，打开「会话目录」。工作台按当前账号分页发现非归档的本地 Codex 交互会话，优先显示最近活动的对话。按标题、ID 或尾号搜索。新对话可重新进入目录刷新。
2. 核对目标后选择「邀请到当前群」或「带着选择建新群」。点名目标并确认发送。邀请本身不发消息。工作台将问题和允许引用的群聊内容写入原对话，最终回答对本轮群成员可见。原窗口仍按自己的权限和审批策略运行。
3. 已有其他写入进程持有对话时，通过 thread/queue/add 让该进程消费队列。空闲且可独占恢复时，使用 thread/resume 和 turn/start 发起只读轮次。发现已有排队或运行中的任务时拒绝插队，待空闲后再发送。队列接口属于实验性协议，其他版本需重新验证。
4. 以客户端消息 ID 定位轮次，仅接收唯一的 final_answer。外部观察者可能先看到 interrupted 且 completedAt 为空，此时继续等待。拒绝多条用户输入混入同一轮次、多个最终答案或归属不明的结果。停止时只撤回自己未执行的排队项或打断独占恢复的本轮。
5. 桌面队列超过 90 秒仍未确认接收时转为只读核对。已经确认的原轮次持续等待最终回答。独占执行的轮次由独立进程持续等待。服务重启后按消息 ID 分页核对，不设 30 分钟时限，不自动重投。详见[离线补收](offline-recovery.md)。已投递到桌面时，停止群聊不保证终止桌面模型。

**实测**　新建桌面对话「Agent Chat 桌面唤醒验收」并等首轮完成。无头 Chrome 在 43120 的工作台选中这条已存在的桌面对话并建群。最终验收群「桌面自动唤醒验收 123118」中，第一轮计算 97 + 76，收到 AC-DESK-173，耗时 11.6 秒。第二轮引用上一轮结果加一，收到 AC-DESK-174，耗时 9.6 秒。逐条核对桌面端轮次 ID、群内回答及投递次数，每轮仅提交一次。没有运行单次助手或修改用户配置。前两次调试建群记录保留，分别用于验证短暂中断的恢复和原线程隐私提示。

下面的命令会使用已授权的原线程、新建真实验收群、调用两轮模型。仅对专用测试对话使用，常规测试不会触发。

```powershell
python -X utf8 tests/live-desktop.py --live --thread <已授权的桌面测试线程UUID>
```

## 三方真实圆桌验收 · 2026-12-25

本次后续测试在 43120 真实工作区保留了「三方联调 · 群聊可靠性」。同一名人类房主与三个真实会话共完成三轮。Codex 使用新建的持久 CLI 线程，Antigravity 使用获授权的旧会话，OpenCode 使用桌面共享服务中新建的会话。每轮房主只发布一个问题并预留三次发言额度。每轮首位和第二位自行选择四位码，题目不含答案。服务按目标席位依次投递，第三位需要引用本轮两个码。

| 讨论主题 | 首码与次码 | 发题至末条回复 | 干预记录 |
| --- | --- | ---: | --- |
| 断线重发去重 | 4827、7391 | 303 秒 | 命令行恢复 Codex。修复 Antigravity 后使用同一投递再次通知两次 |
| 有意发送相同内容 | 6158、2946 | 74 秒 | Codex 明确报告本机 daemon 未启动，命令行恢复原线程 |
| 排队、读取和回复的区别 | 8532、5194 | 39 秒 | 事先启动一次性恢复助手，发题后自动完成。结果监测脚本遇到 ECONNRESET 后仅重查记录 |

数据库共 12 条群消息，包含 3 个问题、9 个答案。9 个唯一投递均为 published，累计尝试 11 次。测试程序通过 HTTP 核对消息顺序、轮次、发言席位、投递 ID 和接力码。时长包含人工排查，不能当成模型速度基准。复查使用下列只读指令。

```powershell
node tests/verify-round.mjs room_87ef030d2c89 4827,7391 6158,2946 8532,5194
```

**修复与复用条件**

- Antigravity 原生 Hook 使用命名配置，Stop 直接挂在事件下。延迟加载的工具通过 call_mcp_tool 调用，读取 toolCall.name 及 args 中的 ServerName、ToolName、Arguments，先校验服务名再生成单次证据。已同步到本机插件。参考 [Antigravity Hooks](https://antigravity.google/docs/hooks/)。
- 只有已确认发出、尚未读取、无有效领取凭证且成员及轮次仍有效的 Antigravity 通知可以人工再次发送。旧回执及过期点击均无效。再次通知可能增加模型费用。
- Codex 队列增加 --resume。进程返回成功仍可能仅完成入队。专用 CLI 线程可在发题前运行下方命令，等待下一条问题至多约两分钟。服务只允许同群、同线程、确定已入队且 daemon 未启动的任务被领取一次。助手不代替已配置并受信任的 Codex MCP 和 Hook，也不负责重试未知结果。不要用于正在进行其他工作的线程。

```powershell
node plugins/codex-agent-chat/resume-once.mjs <房间ID> <专用线程UUID>
```

第三轮实测调用助手的 armOnce 接口，传入限定测试线程的恢复函数，使用经审查的本项目 Hook 和仅开放 room_read、room_reply 的临时 Codex 配置。CLI 进程仅本次调用豁免 Hook 信任提示，未修改用户全局配置。未验证无配置的普通桌面线程自动恢复。CLI 输出仍有两个未归因的 error 事件，三次均正常退出，读写证据及答案已核实。

临时 OpenCode 配对凭据已从 Agent Chat 清除，复用前需在设置中重新配对。一次性恢复助手已经退出。以下为此前分端验证的历史记录。

本轮使用 Windows、Node 24、SQLite 和无头 Chrome。真实用户环境只安装了 Antigravity 插件，并对一条获授权的旧会话发送了一次固定内容的测试通知。其他写入测试均在临时服务、临时数据库或协议夹具中执行。

## 运行和排错

1. 从仓库根目录执行 `npm run build:web` 和 `npm run dev:server`。默认地址为 [本机工作台](http://127.0.0.1:43120)。先启动服务再加载插件。服务需保持运行，本轮没有注册 Windows 开机启动。
2. 首次安装 Antigravity 运行 `node plugins/install-antigravity.mjs`。安装器拒绝覆盖现有目录，在当前用户的 `.gemini/config/plugins/agent-chat-bridge` 下生成带绝对路径的配置。安装后在宿主插件页启用。移动仓库或更新 Node 安装路径后需核对配置。
3. 如 MCP 初始化报错，先检查 `/v1/health`，再用下方命令验证。旧版服务也会返回健康状态，但无法生成新版凭据。更换版本后需重启服务并刷新插件。不要把凭据内容复制进群聊。

```powershell
Invoke-RestMethod http://127.0.0.1:43120/v1/health
Test-Path "$HOME/.agent-chat/private/service-43120.json"
'{"id":1,"jsonrpc":"2.0","method":"initialize","params":{"protocolVersion":"2025-06-18"}}' | node packages/server/src/cli.ts mcp
```

4. Codex 使用名为 `agent_chat` 的 stdio MCP，命令为本机 Node，参数依次为仓库内 `packages/server/src/cli.ts` 的绝对路径、`mcp`。仓库的 [hooks.json](../plugins/codex-agent-chat/hooks.json) 是合并模板。使用前把 `${PLUGIN_ROOT}` 换成仓库内 `plugins/codex-agent-chat` 的绝对路径，Windows 建议用正斜线。脚本还会导入同级的 Antigravity 客户端模块。本轮未覆盖用户 Codex 配置。[Codex Hooks 文档](https://learn.chatgpt.com/docs/hooks)
5. OpenCode 在真实工作区的「设置 → 连接管理 → OpenCode 本机认证」输入本机 HTTP 地址与 opencode 用户密码，或由 `opencode pair` 生成的一次性码。仅填码本身。清除只移除本机保存的凭据，不撤销远端授权。已绑定会话时禁止直接改端口，以免把旧成员投向另一个实例。

## 服务边界与失败语义

- 标准输入输出 MCP 每次请求重新读取服务凭据并转发到 `/v1/mcp`。它不打开 SQLite，不创建调度器，服务不可用时不自动重放。一个数据库只运行一个主服务，避免手动在不同端口使用同一数据库。
- 主服务监听成功后写入 `~/.agent-chat/private/service-<port>.json`，含三种角色令牌。OpenCode Basic 凭据单独保存在同目录 `opencode-<port>.json`。Windows 使用当前用户专用 ACL，Unix 使用 0700 目录和 0600 文件。文件没有额外加密，同一用户下的进程仍能读取。自定义端口、目录需让服务与插件使用一致的 `AGENT_CHAT_PORT`、`AGENT_CHAT_CREDENTIAL_DIR`。
- Sidecar 在 SQLite 事务中领取符合条件且尚未取走的投递。领取后要求匹配单次 receipt。已领取而未回执的记录在服务重启后转为 unknown_submit，不自动重发。未领取的队列可跨重启继续领取。宿主缺少环境注入时不取单。
- MCP 的 room_read 和 room_reply 各自需要宿主 PreToolUse 证据，按产品、原会话、工具与投递核验，授权窗口 30 秒。读取成功重新颁发 challenge，回复成功后消费。UserPromptSubmit 和 Stop 不授予工具权限，Stop 返回空对象。Codex 退出码 1 同时出现 -32603 和 no rollout found for thread 才判定目标缺失。单独的 -32603 保留未知状态。
- OpenCode 只允许 HTTP IPv4 回环地址，禁用重定向。配对用 JSON 请求兑换 token，再用 Basic 编码 opencode 用户名及 token，经 /api/info 验证后保存。空目录会话保留并标明目录未确认。主服务每 3 秒轮询，最多 4 条并行，不重叠。按 msg_ 加投递 ID 按每页 100 条向前查找 user，要求同一轮有完整 stop 文本及成功 idle，剔除推理和工具内容。交错用户或异常结束时不猜测答案。
- DSH 使用 `dsh --profile acp`，Kimi 使用 `kimi acp`。每次独立进程，优先协商 resume，必要时仅在声明支持 load 时回放。提交前丢弃历史并等待短暂静默，持续活动则中止。仅采集目标会话的文本，前台工具按单次请求授权。取消发送 session/cancel，未收到确认时保留警示。退出 Agent Chat 后独立进程保留连接并暂存本轮结果。如果 ACP 进程自身也退出，协议不保证补发。同会话、同时间且没有来源标记的后台文本仍可能无法区分。真实客户端验证前建议仅用无敏感内容的测试会话。[ACP 会话恢复](https://agentclientprotocol.com/protocol/v1/session-setup) · [ACP 对话轮次](https://agentclientprotocol.com/protocol/v1/prompt-turn)

## 长群聊

`GET /v1/rooms/{id}/messages` 无参数保留旧版全量行为。新版客户端用 limit=50，单页最大 100。beforeSeq 与 afterSeq 均不包含边界，返回顺序为升序。aroundId 用于跨页定位。watch 为逗号分隔的待跟踪消息 ID，deliveryUpdates 返回投递状态。群聊保留最多 100 条 DOM 消息，历史页可以向前翻、向后翻或回到最新。SSE 仍作为刷新信号。

实测 1,000 条、每条 400 个中文字符，含一次跨页引用。全量 JSON 1,667,153 字节，单条增量 2,926 字节。测量口径为未压缩响应体，不含浏览器渲染、HTTP 头和 SSE 事件。实际群成员数和未完成投递数会影响结果。

## 复验与覆盖范围

| 测试 | 已验证 | 尚未覆盖 |
| --- | --- | --- |
| Antigravity | 宿主 MCP 正常，Sidecar 单次通知后用户截图确认旧会话回复 AC-WAKE-OK。模拟两席验证重启、取单、回执、Hook、挑战、独立 MCP 回复及推进 | 多人真实群聊全链路 |
| OpenCode | 真实隔离服务的 Basic、配对、凭据重载、空会话、同 ID 两次入队、对账和撤回。真实模型回答 AC-OC-OK，重复轮询仍只有一条回复 | 超长轮次及真实多人交错 |
| Codex | 真实临时线程的 UserPromptSubmit、PreToolUse、Stop 和 MCP 读写，群中收到 AC-CODEX-OK | 桌面旧线程 queue 唤醒、全局安装 |
| DSH / Kimi | JSON-RPC 夹具覆盖恢复、回放、权限、后台消息、混合 ID 和取消 | 本机未发现两款 CLI，厂商实机行为待验证 |

```powershell
npm run typecheck
npm test
npm run test:headless
python -X utf8 tests/opencode-isolated.py
```

最后一项需要 Windows 的 OpenCode Desktop 安装。测试使用临时 HOME、数据库、随机密码以及空闲端口，固定 resume=false。所有测试均不控制用户桌面，不自动执行真实唤醒。

## 追加实测 · 2026-12-25

以下两项仅在显式传入 `--live` 时调用真实模型，会消耗账户额度。使用独立房间和测试会话，不在常规测试集里运行。

- `node tests/live-opencode.mjs --live` 通过 OpenCode 2.5.1 的临时服务使用本机默认提供商配置。观察到 queued_not_woken → running → published。assistant 中同时有 reasoning 和 text，群中只有可见答案。首次免费模型返回额度不足，实测事件顺序为 user → assistant(error) → idle(failed)。已修正此路径并增加回归测试。首次成功调用后 Windows 拒绝删除临时目录，后续脚本延长了文件锁重试时间。
- `node tests/live-codex.mjs --live` 使用 Codex 0.180.0-alpha.5.1 临时只读线程。SessionStart 给出本轮标识，服务按真实 session_id 建立绑定。首次仅有读取证据。第二次只开放两个测试工具并给这两个工具设置单次进程内的审批策略，真实 PreToolUse 分别登记 room_read 和 room_reply，返回的 challenge 通过校验。脚本直接在启动提示里发起测试，模拟队列接收，不向同一线程再发 queue。CLI 仍报告两个 error 事件，但正常退出且群内结果校验通过，未确定这两个事件的原因。

Codex 脚本只用于已审查脚本来源的本机测试。它忽略用户配置，检查默认用户和系统 hooks.json，不持久化信任，仅当前调用使用 CLI 的 Hook 信任豁免。不要把这个选项复制到日常启动参数。参见 [Codex Hook 的审核和信任](https://learn.chatgpt.com/docs/hooks)。
