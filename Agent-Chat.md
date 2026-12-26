# Agent Chat 跨应用对话协作设计

> 0.2 试用版进展见[工作台与 Windows 桌面版使用说明](docs/workbench-0.2.md)。下文中的早期设计和差距表保留作对照。

**技术调研与产品方案 · 2026-12-24 · Windows 单机优先 · 设计评审稿**

把 Codex 里做过架构分析的对话、Antigravity 里排查过故障的对话、OpenCode 里跑过测试的对话拉进同一个房间。每位成员保留自己的上下文，按需发言。你能在群里追问、暂停、要求复核，最后拿到有出处的结论。

**界面预览**　[打开群聊](./Agent-Chat-UI.html#chat) · [体验引导](./Agent-Chat-UI.html#start) · [查看静态大图](./UI-chat.png) · 桌面产品与 UI 定稿见第 14～17 节。

**实现与验收进度**　[第二轮联调记录](./docs/bridge-validation.md) 区分实机验证、模拟验证与待验证能力。

## 01　结论与推荐路线

**一个会话就是一个群成员。** 同一个 agent 可以把多条会话同时加入同一个群。两条 Codex 会话可以单独组群、互相提问，也可以和多条 Antigravity、OpenCode、DeepSeek Harness、Kimi Code 会话一起讨论。每条会话保留自己的上下文、群昵称、权限和发言记录。产品、账号、模型和窗口用于识别来源，群人数按实际入群的成员统计。

第一版先验证两条已有桌面对话能否互相问答，再做有发言上限的本地群聊。最大的风险是多个窗口同时活动时，系统把答案归给错误的成员或问题。

| 你希望做的事 | 调研结论 | 第一版如何处理 |
|---|---|---|
| 让一个指定的 Codex 对话找一个指定的 Antigravity 桌面对话讨论 | 两端都有官方定向投递入口。尚未在本机完成真实双向联调 | 先做原对话配对与两次往返，逐端验证唤醒、回执和窗口可见性 |
| 让 Antigravity 主动问回 Codex | 可通过插件里的 MCP 工具提交问题，或由房间按预设顺序回传 | 一次提问对应一次授权发言，反问可占用下一次发言 |
| 拉入某个已有 OpenCode 对话 | 本机 v2 支持按会话 ID 查找、入队、回读。隔离测试验证了重复入队去重 | 优先连接拥有该会话的共享服务，按消息 ID 跟踪 |
| 同一应用的多条对话一起入群 | 每条已绑定会话各占一个席位。同一条会话开两个窗口仍只算一位 | 批量选择、分配群昵称、逐个点名。可只邀请一种产品，允许同产品的不同会话互相发问 |
| 让它们在后台无限互聊 | 能不断触发调用，但成本、跑题和互相授权风险高 | 默认由人启动有上限的讨论，结束后等待下一条指令 |
| 共享所有历史、自动一起改代码 | 共享历史会泄露无关内容，多写者会产生冲突 | 按发言分享，执行另行授权，先实现一人写、多人审 |

**推荐组合**　桌面原会话用 Codex Queue 与 Hooks、Antigravity App Sidecar 与 MCP、OpenCode v2 API。由本地服务保存房间记录和发言顺序。需要更可控的自动运行时，接入 Codex App Server、Antigravity CLI ACP 和 OpenCode Server。后者可以与原窗口成员混用，界面要标出哪些是副本。

**下一批明确支持的目标**　DeepSeek Harness 和 Kimi Code 都纳入 M4。两者都要能选择指定的已有会话，参加点名问答、双向讨论和多人群聊。首轮用 ACP 续接空闲会话，能否在原窗口正在使用时实时加入，按客户端分别验证。详见第 05 节和第 12 节的扩展验收。

**先验证再决定自研范围**　先把 [KeeVeeG/multi-agent-bridge](https://github.com/KeeVeeG/multi-agent-bridge) 当作定向投递的对照实现，用 [Alex-R-A/multi-agent-collaboration-mcp](https://github.com/Alex-R-A/multi-agent-collaboration-mcp) 比较群聊体验。若前者能通过第 12 节的原会话测试，就在其外层加房间调度。只有收发、授权或稳定性达不到要求时，才替换对应适配器。

本文用**官方**表示厂商或协议维护者的公开说明，用**本机**表示实际检查过的行为，用**项目自述**表示开源项目自己的说明，用**待验**表示证据不足以证明端到端能力。应用随附的内置文档单独注明版本，作为该版本的实现线索。其余产品交互、阈值和工期均为设计建议。

## 02　一次真实使用会是什么样

### 三个应用，五位会话成员

在「邀请已有对话」里，按应用展开列表，勾选多条对话，一次确认入群。先显示项目、标题、ID 尾号和在线状态。无法列举会话时，可以逐个配对。已入群的会话标为「已加入」，不重复计数。下面这个群有五位会话成员，加上你共六位。

| 群昵称 | 来源与会话尾号 | 这条对话已有的上下文 |
|---|---|---|
| @架构 | Codex · …84a1 | 设计过订单创建接口 |
| @审查 | Codex · …53b8 | 审过支付幂等逻辑 |
| @排障 | Antigravity · …7c20 | 排查过线上超时 |
| @前端 | Antigravity · …129d | 了解用户重复点击的场景 |
| @回归 | OpenCode · …de19 | 维护回归测试 |

假设五条会话均可自动响应。你在群里问「订单提交超时后，应该重试吗？」并选择以下发言对象。示例中的点名都由成员选择器生成。

- **只选 @审查**。只请求第二条 Codex 会话回答。点「回复」追问时仍然找到这条会话，其他人可以看见公开讨论，但不产生调用。
- **选 @架构 和 @审查**。两个 Codex 可以各自独立回答，也可以选「圆桌讨论」，由架构先提案、审查再找反例。两种模式均需要两次发言，打开自动主持后圆桌最多发言四次。
- **选「全部 Codex」再单选 @审查**。预览里只列出架构和审查两位，重叠选择不会让审查答两遍。
- **选「所有会话成员」**。独立回答需要五次发言。若只剩默认的四次额度，发送前提示还差一次，由你增加额度或减少接收者。系统不会默默略过第五位。

### 从两个已有窗口开始

1. 你在房间里点「邀请已有对话」，选择项目与 Codex 的「登录重构 · …84a1」。如果当前客户端无法列举对话，就从目标窗口输入一次性配对码。房间显示来源、项目、最近活动、ID 尾号和权限。
2. 你在 Antigravity App 的「线上超时 · …7c20」中输入「加入讨论 K7Q4-M8CT」。已启用的桥接插件登记这条对话。房间和原窗口都显示同一配对指纹，确认后生效。示例码只用于说明交互。
3. 你选择「只讨论 · 最多 4 次发言」，输入「订单创建超时后，客户端要不要自动重试？请结合你们之前的分析，先不要改代码」。原窗口里的私有记录默认不进入房间。
4. Codex 提出方案，Antigravity 指出反例，Codex 修订。你临时拉入 OpenCode 的「回归测试 · …de19」，仅分享这三条消息，请它列出能证伪方案的测试。四次发言用完后自动暂停。
5. 你可以把结论发回选定窗口、继续追问，或把其中一项转成需要审批的实施任务。发送摘要也可能触发新一轮模型运行，发送前单独标明。

### 群聊样例

以下为虚构示例，用来说明路由与停止条件。括号里的编号可以点回原发言。

| 消息 | 群里看到的内容 | 实际新增的调用 |
|---|---|---|
| #41 你 | @架构 @排障 讨论订单重试，先由架构给方案，排障给反例 | 只唤醒架构 |
| #42 架构 · Codex | 建议超时重试一次。@排障 你看到过服务端已提交但客户端没收到响应吗？ | 唤醒排障，带 #41、#42 |
| #43 排障 · Antigravity | 看到过。首次写入成功后响应丢失，再提交可能产生第二笔订单。需要确认幂等键的有效期 | 唤醒架构，引用 #43 |
| #44 架构 · Codex | 修订方案。仅在同一订单沿用幂等键且服务端保证去重时重试，否则先查询结果 | 等待你指定第 4 位发言者 |
| #45 你 | @回归 只看 #42～#44，给两个测试，不执行 | 唤醒新加入的 OpenCode |
| #46 回归 · OpenCode | 模拟提交后丢包再重试，断言只有一笔订单。再测两次请求并发到达，断言两次返回同一订单号 | 额度耗尽，停止 |

**房间结论**　#43 否定了无条件重试。#44 给出有条件的替代方案。#46 给出验证方法。幂等键有效期、并发去重保证仍未证实，测试尚未运行。产品可以用规则汇总这些标记。需要模型代写总结时，要事先留出一次发言。

### 加入、改名与离开

- **批量加入**。每个选择项单独显示结果，例如「已加入 3、原本在群 1、待配对 1」。单项失败只重试该项。新成员从获准的起点开始读消息，不追加到已开始的轮次。
- **昵称与角色**。同名时附加应用和可区分的会话尾号。昵称和职责可以改，原生对话标题不随之更改。历史保留发言时的昵称，并能查看该成员的现名。切换模型不改变原会话身份，分叉产生的新会话需要另行邀请。
- **静音、暂停与退群**。静音只关闭该成员的提醒。暂停会阻止给该成员派新任务。移出群会撤销其本次入群权限，取消尚未提交的投递，保留历史署名和原生会话。三种操作都不影响同应用的其他成员。
- **重新加入**。重新确认范围并分配新的成员 ID。旧提及、待审批操作和迟到的回答都不能转给新成员。原会话本身可能仍记得上次参加讨论的内容，严格隔离时用新会话。

### 三种容易混淆的体验

| 成员标签 | 历史和后续消息 | 必须给用户的提示 |
|---|---|---|
| 原会话 | 在目标应用同一会话 ID 中继续。是否能即时唤醒、原窗口是否即时刷新另行标记 | 写入可能改变原对话后续回答，也可能触发它已有的工具权限 |
| 导入副本 | 从某条会话复制历史，后续在另一条会话演进 | 显示来源、复制时间和新 ID，原窗口无自动回写 |
| 新会话 | 由房间创建，只接收当前授权的背景材料 | 可以从干净上下文开始，适合跨项目或高保密任务 |

另有独立的在线状态「可自动回复 / 仅能投递 / 下次发言时收取 / 等待人工 / 离线」。例如，原会话可以是离线状态，副本也可以在线。不要把会话来源和在线能力合并成一个绿点。

## 03　本机核验与证据范围

首次检查时工作目录为空，尚未初始化 Git。以下是对 Windows 上已有工具的只读检查和临时环境测试。没有安装桥接插件、改变现有配置、读取真实聊天内容或调用模型。临时测试使用独立的配置与数据目录。

| 组件 | 找到的版本或入口 | 实测范围 | 尚未证明 |
|---|---|---|---|
| Codex | CLI `0.180.0-alpha.5.1` | 核对命令帮助，对比默认与实验版 Schema，完成隔离握手、空列表查询和队列权限探测 | 桌面线程与 CLI 是否由同一服务托管、排队后能否自动醒来、Hook 关联 |
| Antigravity | App `2.43.0.0`，存在 `~/.gemini/antigravity/bin/agentapi.bat` | 核对 `agentapi` 帮助、随附的会话服务与侧栏说明。PATH 未发现独立 `agy` | 普通旧会话能否接收、各宿主是否授权查询状态、忙碌投递和回复关联 |
| OpenCode | Desktop `2.5.1.0`，随附 CLI 自报 `v2.5.1` | 私有服务、临时数据库，创建空会话、重开查 ID、查询收件箱、两组去重测试、无效目标查询 | 本机桌面实例用 `opencode pair` 接入后的实时事件顺序、用户中途插话时的回复归属 |

### 可以复核的观察

- **Codex**　以临时 `CODEX_HOME` 启动 `codex app-server --stdio`，依序发送 `initialize`、`initialized`、`thread/list` 和 `thread/loaded/list`。后两者都返回空列表。用虚构 UUID 请求 `thread/read`，该版本返回 `-32600 thread not loaded`。不能仅凭这一个错误判断会话已删除。
- **Codex 队列**　分别运行 `codex app-server generate-json-schema --out <目录>` 及带 `--experimental` 的版本。`thread/queue/add`、`list`、`update`、`delete`、`reorder`、`start` 六项仅出现在后者。隔离进程只读调用 `thread/queue/list` 查询虚构 UUID。关闭 `capabilities.experimentalApi` 时收到 `-32600`，明确要求开启实验能力。开启后收到 `-32603`，提示未找到该线程的存档。这验证了接口门槛，未测试真实排队写入。
- **Antigravity**　本机 `agentapi` 帮助列出 `get-conversation-metadata`、`new-conversation` 和 `send-message`，未列出通用列表命令。发送默认采用 agent 身份，`--as-user` 限于 Sidecar。本机随附的 `~/.gemini/antigravity/builtin/skills/conversations/SKILL.md` 还描述了 `product.v1.ConversationService`。本次只阅读说明，未连接 Language Server。该文件列出了会话管理方法，未列出给已有对话发消息的方法。
- **OpenCode**　临时服务用 `opencode api --standalone` 访问。空列表为 `{"data":[],"cursor":{"previous":null,"next":null}}`，不存在的 ID 返回 HTTP 404、`SessionNotFoundError`。读取测试会话得到原 ID。第一次入队省略 `delivery`，返回 `steer`，用返回 ID 再投递仍只有一项。第二次预置 `msg_probe002` 和 `delivery:"queue"`，相同请求提交两次，该 ID 仍只有一项。两次测试均设 `resume:false`，消息历史为 0 条。**入队、执行、回答是三个独立状态。** 本轮也核对了 `pair --help` 和 `acp --help`，没有实际配对。

可复用的 OpenCode 测试请求如下。只在专门的临时会话里使用。即使关闭自动启动，待处理消息仍可能在该会话下次运行时送达。[官方接口契约](https://opencode.ai/docs/openapi.json)

```http
POST /api/session/{testSessionID}/prompt
Content-Type: application/json

{
  "id": "msg_probe002",
  "text": "local offline queue contract test 2",
  "metadata": { "probe": "fake_002" },
  "delivery": "queue",
  "resume": false
}
```

## 04　三个核心适配器

### 4.1　Codex 原会话

**轻量接入**　先通过用户主动配对的 Hook 取得 `session_id`，或用 App Server 的 `thread/list` 按项目分页选择。以 UUID 为唯一目标。官方提供下面的排队命令，本机也具备该命令。[Codex CLI 命令参考](https://learn.chatgpt.com/docs/developer-commands?surface=cli#codex-queue)

```text
codex queue --thread <UUID> --message "[Agent Chat · D17] 请查收本轮问题"
```

- 已加载的线程先做队列投递。要恢复未加载的线程，可按授权使用 `--resume`，它依赖运行中的 daemon 或选定的远程服务。**恢复失败也可能输出警告并以成功码结束**，此时只标记已排队。不要再用另一条命令补发。
- 接收端试验用 `UserPromptSubmit` 把投递标记绑定到 `session_id + turn_id`，用 `Stop.last_assistant_message` 取候选回答。后者可为空，且 Stop 可能引发继续运行。需确认队列消息在目标版本真的触发了配对 Hook，过滤子任务与中断事件。默认仅分享明确写给房间的回复。桌面插件 Hook 需要用户审阅信任。[Codex Hooks](https://learn.chatgpt.com/docs/hooks)
- 本次环境还提供 Codex 应用内的列举、读取、给线程发消息和等待工具。它们受宿主和用户授权约束。产品不能假设独立进程拥有相同能力。若应用内调用可用，可作为手动入口。

**由房间管理运行时**　需要可取消、可审批和精确回执时，优先让房间以客户端身份连接同一个 App Server，或由它管理专用服务。官方描述了线程、轮次、内容项三层接口。[Codex App Server](https://learn.chatgpt.com/docs/app-server) [OpenAI 架构说明](https://openai.com/index/unlocking-the-codex-harness/)

| 阶段 | 具体调用 | 实现注意点 |
|---|---|---|
| 握手与发现 | `initialize` → `initialized` → `thread/list`、`thread/read`、`thread/loaded/list` | 按账号、工作目录和来源过滤。有存档不等于在当前进程加载 |
| 绑定 | `thread/resume`，需要副本时显式 `thread/fork` | 恢复前核对身份、项目、已有执行者。只读预览不应顺手恢复 |
| 请求 | 空闲时 `turn/start`，存下返回的 turn ID | 忙碌时本地等待。用户明确要求插话才用 `turn/steer` 并带 `expectedTurnId` |
| 回答 | `item/agentMessage/delta`、`item/completed`、`turn/completed` | 增量只做本地预览。校验线程、轮次、成功状态，优先选 `phase=final_answer`。缺字段且有歧义时待确认 |
| 中断与恢复 | `turn/interrupt`、`thread/turns/list`、`thread/items/list` | 仅中断房间拥有的轮次。断线按已存 ID 补读，不能假定收到所有通知 |

**关键边界**　共享 `CODEX_HOME` 只能作为查找数据位置的线索。另起 stdio 服务能读到同一份存档，也无法证明它能向桌面原窗口发送实时事件。M0 先用 `codex app-server daemon version` 核对版本，再在获准的既有连接上核对已加载线程、测试轮次和窗口回显。若无法确认服务归属，保留队列和人工确认。禁止两个写者同时恢复同一线程。

- **默认路径**使用 `codex queue` 和已审核的 Hook。本机帮助列出了 `app-server daemon` 与 `proxy`。解析器接受 `--managed-daemon`，但帮助未公开该选项，不能把它写成用户需要执行的启动步骤。不要为发现已有桌面会话再起一个监听器。
- **可选实验**仅在专用测试环境显式启用 `capabilities.experimentalApi`。如用 `thread/queue/add`，保存返回的 `queuedSubmission.id`，用同一服务的 `thread/queue/list` 对账。提交后状态不明时禁止改走 CLI 再发。独立 WebSocket 监听 `--listen ws://127.0.0.1:<port>` 也属于实验路径，限回环并启用认证。[实验能力与传输](https://learn.chatgpt.com/docs/app-server)
- **独占运行**可选 [Codex ACP 适配器](https://github.com/agentclientprotocol/codex-acp) 或 `codex exec resume <UUID> --json -`，仅用于已确认空闲且交出控制权的会话。本机 Schema 显示部分权限、目录和模型覆盖会持续影响后续轮次，原会话不静默改设置。

### 4.2　Antigravity 桌面原会话

**最值得先验证的路径**　Google 为 Antigravity App 提供受应用管理的后台进程 Sidecar，并明确列出了向已有对话发送消息的 `agentapi send-message`。插件可打包 Sidecar，工作区插件和 CLI 不运行这类后台进程。官方对新会话说明了专用项目，对任意旧项目的可达性、忙碌行为和回复事件没有同等详细的保证。[Sidecars 官方说明](https://antigravity.google/docs/sidecars/) [插件打包与审阅](https://antigravity.google/docs/build-plugins/)

建议全局插件打包原生 Hook、Sidecar 和 MCP 工具三个组件。会话查询是可选的宿主能力。用户在应用里审阅并启用插件。

| 组件 | 责任 | 不依赖的假设 |
|---|---|---|
| 原生 Hook | 从指定配对动作取得 `conversationId`、`rootConversationId`、`workspacePaths` 和 `cwd`，登记目标。只对已绑定根对话报告生命周期 | 不枚举整个历史目录，不用标题猜 ID，不把子 agent 当成新成员 |
| 可选的宿主查询 | 在该版本明确支持、已授权的宿主环境里，`ListConversations` 按 `projectId` 和 `parentConversationId=""` 筛选顶层对话，`GetConversation` 读取 `state.runState` | 只把 `RUN_STATE_IDLE`、`RUN_STATE_RUNNING`、`RUN_STATE_CANCELLING` 当作状态快照。未知状态或无权访问时回到主动配对，不抢占会话 |
| Sidecar | 从本机服务领取单次投递，以 `agentapi send-message <conversation_id> <content>` 送到目标。用 `restart_policy` 管理进程生命周期 | 重启先对账，命令成功不代表已有回答。不复制宿主凭据，不冒充用户 |
| MCP 工具 | 对话调用 `room_read` 取问题，用 `room_reply` 显式提交可公开内容，必要时用 `room_ask` 请求另一席发言 | 不要求把工具输出、日志、整段对话或内部思考同步到群里 |

**状态和侧栏的证据范围**　内置会话说明描述了宿主为特定运行环境提供的本地接口，普通插件、Sidecar 和 Hook 的权限分别待验。房间默认不依赖该接口，也不收集 Language Server 凭据。侧栏可参考本机 `~/.gemini/antigravity/builtin/skills/ui-plugin-navigation/SKILL.md` 中的 `has_web_ui` 与 `ui_config.views` 约定。若目标版本不支持，就用本地网页。另可评估公开的 [MCP Apps 视图](https://antigravity.google/docs/features/)。

建议 Sidecar 只透传固定格式的短通知和不具备单独授权能力的投递编号，正文由绑定会话调用工具领取。本机 `agentapi.bat` 是批处理入口，直接拼入任意群消息会遇到引号、换行、特殊字符和命令解释问题。命令参数只允许经过验证的 ID 和固定文案，避免在进程列表和 Sidecar 日志里出现聊天正文。

**回传优先级**

1. 第一选择是显式 `room_reply`。服务端核验绑定、一次性挑战、当前轮次和接收范围。原生 `PreToolUse` 可作为工具调用与实际 `conversationId` 关联的候选证据，必须先验证对应客户端的参数和时序。身份不明就转人工确认。
2. 原生 `Stop` 提供 `terminationReason`、`fullyIdle` 和 `continuationActive` 等信息，不保证返回完整答案。**桥接插件默认允许停止，禁止无条件返回 `{"decision":"continue"}`**。用户取消、预算耗尽、出错或已在续跑时不再启动新一轮。只有用户允许且该版本格式通过测试时，才按 Hook 提供的 `transcriptPath` 读取本轮新增的可见回答，生成预览。无法识别边界就待确认。[原生 Hooks](https://antigravity.google/docs/hooks/)
3. 若 Sidecar 无法唤醒该目标，降级为收件箱。由用户在原对话说「收取讨论」，或在下一次合适的 `PreInvocation` 中提示有未读。只提示收件，不把群聊内容提升成系统指令。常规 MCP 工具和 Hook 都不保证能唤醒一个已经完全空闲的窗口。[Antigravity MCP](https://antigravity.google/docs/mcp/)

**必须单独验证**　先测 Sidecar 自建对话，再测普通项目中提前创建的对话，两者的成功标准分开记录。如果只有前者成功，产品只能承诺「自动新会话 + 原会话收件箱」。对话已打开、已关闭、切到别的项目、正在运行、等审批、应用重启后的情况都要覆盖。

### 4.3　Antigravity CLI、IDE 与 SDK

| 入口 | 官方能力 | 产品定位 |
|---|---|---|
| CLI `agy acp` | 通过 stdio 使用 ACP，支持列举、加载、恢复、分叉、关闭和权限交互。官方明确排除 App、IDE 保存的会话，对这些 ID 加载、恢复或分叉会返回 `-32002` | 房间自动主持 CLI 讨论的首选，不作为桌面原会话入口。[ACP 支持范围](https://antigravity.google/docs/ide/extensions/acp/) |
| CLI `/resume` → Other | 可从 App 导入一份历史、上下文和工具轨迹的副本 | 用户明确选择导入后，重新绑定 CLI 侧 ID。记录来源，后续不承诺双向同步。[导入行为](https://antigravity.google/docs/cli/commands/resume/) |
| CLI Headless | `agy -p` 可配合 `--conversation <ID>` 和 `--output-format stream-json`，也能持续从 stdin 接收多轮输入 | 自动化备用。按 `result.conversation_id`、`status` 和 `response` 收尾。权限软拒绝也可能退出 0，需检查错误与拒绝信息。[Headless](https://antigravity.google/docs/cli/headless/) |
| Antigravity IDE | 按版本检查 MCP 和 Hook。App 的 Sidecar 能力不可直接套用 | 先支持原窗口主动收发，未验证前不显示可自动唤醒。[Hooks](https://antigravity.google/docs/hooks/?tab=ide) |
| SDK / Remote Control | SDK 能维护应用自己的持久会话。Remote Control 为用户提供从浏览器或移动设备操作的界面 | 适合自建成员或人工接管。公开说明不足以把它们当作第三方读取任意 App 线程的 API。[SDK 会话](https://antigravity.google/docs/sdk/sessions/) [Remote Control](https://antigravity.google/docs/remote-control/) |

### 4.4　OpenCode v2

**先确认是哪一个服务**。本机 CLI 为 v2.5.1。共享服务默认端口为 Windows `28894`、macOS/Linux/WSL `49374`，用户可以改动。用 `opencode service status` 确认当前地址，再校验项目与实例。不要靠固定端口猜测服务身份。[共享服务与端口](https://opencode.ai/docs/cli/web/)

**区分配对链接与会话凭据**。`opencode pair` 输出一次性链接。浏览器兑换后得到会话 Cookie，接受 JSON 的客户端可取得用作密码的会话令牌。配对码短时有效，兑换后的凭据可能长期有效，不能视为单一房间或单一会话的最小权限令牌。只允许本机适配器持有，单独记录失效与撤销方式。禁止记录链接、二维码或凭据。单机版不调用会开启远程访问的 `--remote`。[官方配对机制](https://opencode.ai/docs/cli/web/) [配对 API](https://opencode.ai/docs/build/api/)

- 连接用户正在使用的服务选 [`@opencode/client`](https://opencode.ai/docs/build/client/)。[`@opencode/sdk`](https://opencode.ai/docs/build/sdk/) 用于内嵌服务。
- [`opencode acp`](https://opencode.ai/docs/cli/acp/) 经 stdio 启动私有服务，不连接共享后台服务。它可以列举并恢复持久会话，要求绝对 `cwd` 且项目匹配。进程独立不保证数据独立，先确认原服务没有占用该会话。
- 选用 `@opencode/plugin` 时，v2 在服务端用 `ctx.tool.hook("execute.before", ...)` 和 `ctx.tool.hook("execute.after", ...)`。`tool.execute.before` 与 `tool.execute.after` 是 v1 的钩子名。工具调用结束也不等于助手整轮回答完成。[插件迁移对照](https://opencode.ai/docs/build/plugins/migrate-v1)

| 目的 | v2 路径或事件 | 处理方式 |
|---|---|---|
| 发现与核对 | `GET /api/info`、`GET /api/session`、`GET /api/session/{id}` | 按项目、绝对目录、归档状态和分页筛选，展示 ID。不存在时不创建替代会话 |
| 判断忙闲 | `GET /api/session/active`、`GET /api/session/{id}/inbox` | 只能判断当前服务，先检查是否有用户输入、待审批或其他待处理项 |
| 入队 | `POST /api/session/{id}/prompt` | 每个目标使用唯一 `msg_…`。普通讨论显式设 `delivery:"queue"`，只在已授权执行时启动。草稿留在房间本地 |
| 改变投递方式 | `PATCH /api/session/{id}/inbox/{inboxID}` | 仅修改待处理项的投递方式，不能用来改写正文。切换到 `steer` 会唤醒执行，须核对本房间的条目归属并取得插话授权 |
| 跟踪 | `session.execution.*`，必要时 `POST /api/experimental/session/{id}/wait` | 先实际开始消费事件流，再发请求。等待接口有实验性，需超时和版本检查 |
| 回读 | `GET /api/session/{id}/message` | 入队记录与历史分开。按本轮用户消息 ID 和执行边界找助手可见回复，混入别的输入则暂停确认 |
| 撤销 | `DELETE /api/session/{id}/inbox/{inboxID}`、`POST /api/session/{id}/interrupt` | 前者只撤未执行项。后者影响整个会话执行，非独占时不自动中断 |

官方契约说明 `prompt` 重用同一消息 ID 会返回原条目，跨会话或跨条目类型复用可能产生 409。把房间内部关联 ID 放进 `metadata` 便于对账，该字段对模型不可见。官方网络客户端订阅只提供实时事件，断线不会自动补历史。重新订阅后要用收件箱、活动状态和消息列表补齐空档。[API 参考](https://opencode.ai/docs/build/api/) [OpenAPI 契约](https://opencode.ai/docs/openapi.json) [事件订阅限制](https://opencode.ai/docs/build/client/)

**版本策略**　运行时按服务实际支持的接口和返回形状选择驱动。不要把旧版本示例中的 `/session/...` 路径混进 v2。探测失败时只显示不兼容和诊断信息，不尝试多条写入路径。

## 05　扩展到其他主流 agent

接入评审逐项回答四个问题。能否找到指定旧会话？能否在同一 ID 上继续？能否在空闲时唤醒正在使用的实例？能否把最终回答与请求对应起来？只满足前两项时仍然有价值，但产品不能展示「实时双向」。

| 产品 | 官方公开入口与证据 | 建议支持级别与边界 |
|---|---|---|
| DeepSeek Harness（DSH） | [官方 ACP 服务](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/acp/acp/README.md) 提供根会话列表、无回放恢复、提问与取消。[Headless](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/bundle/headless/README.md) 可按 ID 续聊 | M4 明确接入。先支持空闲原会话，活跃窗口的收发单独评估 Host 接口 |
| Kimi Code | [Kimi Code CLI 的 ACP 服务](https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-acp.html) 提供按目录列举、加载、恢复、分叉、提问和取消。[会话管理](https://www.kimi.com/code/docs/en/kimi-code-cli/guides/sessions) 说明如何按 ID 恢复 | M4 明确接入。先接 CLI 可见的已有会话，单独验证其他客户端占用和后台任务事件 |
| Claude Code | [CLI](https://code.claude.com/docs/en/cli-reference) 可按 ID 恢复，[Agent View](https://code.claude.com/docs/en/agent-view) 可列举后台会话。受管运行可评估 [Claude Agent ACP](https://github.com/agentclientprotocol/claude-agent-acp)。[Agent Teams](https://code.claude.com/docs/en/agent-teams) 属实验功能，默认关闭 | [Channels](https://code.claude.com/docs/en/channels) 处于研究预览。会话需保持运行，可以在后台或持久终端中运行。预置插件需要 Bun。受组织策略限制，不适用于 Amazon Bedrock、Google Cloud Agent Platform、Microsoft Foundry |
| GitHub Copilot | [SDK 迁移公告](https://blog.github.com/changelog/2026-10-28-github-copilot-sdk-is-becoming-microsoft-copilot-sdk/) 与 [Node SDK](https://github.com/microsoft/copilot-sdk/blob/main/nodejs/README.md) 说明新版 `@microsoft/copilot-sdk` 可随平台包提供运行时。原生 CLI 支持 [`copilot --acp --stdio`](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server) | [SDK 持久化说明](https://github.com/microsoft/copilot-sdk/blob/main/docs/features/session-persistence.md) 明确，处理过消息的持久会话可以用其 ID 恢复。创建时自定义 ID 可选，自动生成时保存 `session.sessionId`。用 `listSessions` 核对可见范围，再 `resumeSession`，不推定可接管任意 VS Code 聊天 |
| Cursor | [Cursor SDK 发布说明](https://cursor.com/changelog/sdk-release) 描述了持久 agent 和每个 prompt 对应的 run、流式事件与取消 | 先用 SDK 管理的 agent ID 与 run ID。已有编辑器聊天能否原地加入需独立验证，不能把云端 ID 当本地聊天 ID |
| Kiro | [Kiro CLI ACP 文档](https://kiro.dev/docs/cli/acp/) 列出按 ID 加载及版本差异 | 用通用 ACP 客户端实测，逐版本协商能力，拒绝状态不算有效回复 |
| Cline | [产品入口](https://docs.cline.bot/cline-overview) 包括 ACP 模式，[Tasks](https://docs.cline.bot/core-workflows/task-management) 定义任务上下文 | 先接可协商的 ACP 新会话。已有扩展任务与 CLI ID 的互通待验 |
| Gemini CLI | [会话管理](https://geminicli.com/docs/cli/session-management/) 提供列举与恢复。[Google 迁移公告](https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/) 说明个人与企业、API 密钥用户的差异 | 用于仍可用的存量环境。新个人用户优先接 Antigravity CLI，两个命名空间分开 |
| 只有 MCP 的其他客户端 | [MCP 工具协议](https://modelcontextprotocol.io/specification/latest) 支持客户端调用工具 | 保底支持从原对话主动入群、收取和回复。宿主不支持后台触发时就显示「手动收取」 |

### DeepSeek Harness 与 Kimi Code 的接入差异

这两个席位绑定的是产品里的指定会话。即使 OpenCode 也能调用 DeepSeek 或 Kimi 模型，它也不会自动继承这两款产品的原会话、项目权限和任务历史。本机当前 PATH 未发现 `dsh` 和 `kimi`，以下为官方能力核对和拟定方案，未做本机端到端测试。

**DeepSeek Harness**

1. 用 `dsh --profile acp` 启动受管进程（对应仓库 `packages/acp` 的 `@deepseek-ai/dsh-acp`）。握手后用 `session/list` 按绝对工作目录筛选可恢复的根会话，用户选定后用 `session/resume` 核对原目录并恢复。该实现要求会话非活跃，且不支持 `session/load`、历史回放和 ACP 分叉。目标仍在运行时显示「等待原会话释放」，不要悄悄切换到新会话。[DSH ACP 能力表](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/acp/acp/README.md)
2. 每个会话一次只发一条 `session/prompt`。等待请求结束，结合已提交的助手消息和终止原因确认答案。**请求报错后输入仍可能留在队列里**，后续唤醒可能触发执行。先冻结该席位，优先通过宿主核对。`$DSH_HOME/sessions/` 只能作为配置线索，JSONL 后端支持自定根目录，默认使用 Zstandard 压缩，也有其他后端。不得假定能直接逐行读取或把读取失败当成未投递。[ACP 运行语义](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/acp/acp/README.md) [存储后端](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/session/session-persistence-jsonl/README.md)
3. [Session Controller](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/api/session-controller/README.md) 记录了宿主内部用 `requestId` 对账的做法，外部接入需另验。Web 配置可选启用 [`session_send_message`](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/session-control.md)，仅在用户明确要求时向另一条普通 DSH 会话发消息。它默认关闭，不能发往子代理，`acp`、`headless`、`sdk` 和 `sdk-minimal` 均不提供。返回 `message_id` 只代表输入进入目标队列，不证明执行或回答。它不能直接投递给 Kimi Code 等其他产品。[工具收据](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/session/tool-session-control/README.md)
4. 已确认独占的空闲会话可备选 `dsh --profile headless --session-id <ID> --json -`，从标准输入读取问题。核对首个 `session` 事件里的 ID、进程退出码为 0、`final.reason.kind` 为 `completed`。缺失 ID 或终态异常时停止，不能在 ACP 请求结果未知时改用此入口补发。[Headless 事件与恢复](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/bundle/headless/README.md)

**Kimi Code**

1. Windows 版的 [Bash 工具](https://www.kimi.com/code/docs/en/kimi-code-cli/reference/tools.html) 默认使用 Git Bash。需要执行 shell 命令时检查 Git for Windows 与可用 shell，单独探测 ACP 启动能力。以宿主工作目录为准，明确来自 Git Bash 的 `/e/repo` 才转换成 Windows 路径 `E:\repo`。WSL、UNC 和远程主机各自解析，不能仅靠字符串相似就合并项目。用 `kimi acp` 按 `cwd` 调用 `session/list`，优先以 `session/resume` 续聊。获准回放才用 `session/load`，用户主动选择副本才走 `session/fork`。手动恢复可用 `kimi --session <ID>`。[会话管理](https://www.kimi.com/code/docs/en/kimi-code-cli/guides/sessions)
2. `session/prompt` 发出后，按会话和 `messageId` 归并可见回答片段。将权限请求交给人，过滤思考片段、重试提示和回放。收到 `end_turn` 后仍要监听，后台任务或定时任务可能独立发出 `session/update`。这些更新进入单独的活动记录，不能自动充当上个问题的第二份回答。[Kimi ACP 消息与后台轮次](https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-acp.html)
3. 收到明确的 `turn.agent_busy` 时先排队等待空闲，重新检查发言额度和绑定后再尝试。其他客户端占用同一会话时提示用户释放或改为手动收取，不自动接管、不关闭会话锁。CLI、Web 和 IDE 是否能共同操作同一活动会话分别验收。[Kimi Code CLI 更新记录](https://www.kimi.com/code/docs/en/kimi-code-cli/changelog.html)

### 协议怎样分工

| 协议 | 谁发起 | 适合放在系统哪一层 | 它解决不了什么 |
|---|---|---|---|
| MCP | agent 宿主调用房间工具 | 给原对话提供收件、发言和提问工具 | [2026-07-28 规范变更](https://modelcontextprotocol.io/specification/2026-07-28/changelog) 移除了协议层会话与初始化握手，变更订阅用 `subscriptions/listen`，Tasks 移至 `io.modelcontextprotocol/tasks` 扩展。SEP-2577 已弃用 Sampling，弃用期内仍有实现。新设计不依赖它，也不靠 MCP 连接识别聊天身份或唤醒空闲窗口 |
| ACP | 房间作为客户端驱动 agent 进程 | 统一新建、恢复、输入、权限、流式输出和取消。区分厂商原生入口与社区适配器 | 各产品会话库、恢复和回放能力各异。先协商版本与能力，再决定何时算完成。[v1 概览](https://agentclientprotocol.com/protocol/v1/overview) [v2 迁移指南](https://agentclientprotocol.com/protocol/v2/migration) |
| A2A | 服务作为客户端调用对方 agent 服务 | 后续对接远程团队、独立服务、任务交付和产物 | 远程 `contextId` 对应一段交互，`taskId` 对应任务。两者都不天然指向本地桌面线程。[任务生命周期](https://a2a-protocol.org/latest/topics/life-of-a-task/) |
| 厂商接口 | 房间适配器或应用内插件 | 与原会话及运行时精确绑定，保留厂商特有的收件箱、重试和审批语义 | 每家接口都要有单独的版本测试、失败状态和降级路径 |

**MCP 兼容策略**　2026-07-28 版移除了 `initialize` / `notifications/initialized` 与 Streamable HTTP 的 `Mcp-Session-Id`。每个请求要在 `_meta` 中携带协议版本和客户端能力。变更订阅不能当作消息必达机制，仍需房间游标补读。兼容旧版宿主时按传输的版本检测规则保留旧握手。两种模式都需独立验证每次工具调用的成员身份与房间权限。这里的变化不影响 ACP 和 Codex App Server 自己的初始化流程。[MCP 传输兼容规则](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports)

**ACP 的完成与恢复规则**　按 `initialize` 实际协商的版本选择处理逻辑。v2 当前处于 Preview，先保留 v1 路径。两种版本都要把历史回放与可发布的新回答分开。[版本协商](https://agentclientprotocol.com/protocol/v2/initialization) [版本迁移](https://agentclientprotocol.com/protocol/v2/migration)

| 行为 | ACP v1 | ACP v2 Preview |
|---|---|---|
| 恢复 | 检查 `sessionCapabilities.resume`、`loadSession` 和列举能力。按需选 `session/resume` 或回放历史的 `session/load` | 统一使用 `session/resume`。省略 `replayFrom` 时同步当前状态，不重播历史。用 `{"type":"start"}` 请求全部保留历史 |
| 完成 | `session/prompt` 最终响应包含停止原因。取消后也要等终态 | **成功响应只确认受理**。从 `session/update` 的 `state_update` 观察前台状态和停止原因，核对本轮归属后再发布和调度下一席 |
| 断线 | 没有按游标补齐丢失通知的通用保证。可以通过支持的重载重建历史，不能据此恢复所有瞬时事件 | 回放包含游标所在条目，必须去重。未知游标类型可收到 `-32602`。不能假设任意序号都能续传，也不能用空闲快照证明上次请求从未执行 |

参考 [v1 会话加载](https://agentclientprotocol.com/protocol/v1/session-setup)、[v1 轮次](https://agentclientprotocol.com/protocol/v1/prompt-turn) 与 [v2 回放语义](https://agentclientprotocol.com/protocol/v2/session-setup)。

## 06　已有开源方案与复用决策

下表依据各项目公开 README 和操作文档。没有运行第三方安装脚本，也没有把项目作者的兼容性声明当成本机测试结果。实际采用前需固定提交版本，核对许可证、安装改动、卸载流程、依赖和本机权限。

| 项目 | 已经做到的部分 | 需要补测或自行实现的部分 |
|---|---|---|
| [KeeVeeG/multi-agent-bridge](https://github.com/KeeVeeG/multi-agent-bridge) · MIT | 与目标最接近。提供跨应用发现、按目标 ID 投递、回执、Windows 支持及手动面板。覆盖 Codex、Antigravity、OpenCode、Claude Code | [操作参考](https://github.com/KeeVeeG/multi-agent-bridge/blob/main/docs/REFERENCE.md) 涉及不同的桌面和终端通道。逐个判断哪些依赖非公开实现。验证普通旧对话、精确回传、取消、房间级授权 |
| [Alex-R-A/multi-agent-collaboration-mcp](https://github.com/Alex-R-A/multi-agent-collaboration-mcp) · Apache-2.0 | 同机 SQLite 房间、网页查看、@提及、认领、回复等待和部分客户端唤醒 | 项目说明身份由参与者自报，查看页面默认没有登录。适合验证群聊交互，生产设计需要补身份、权限、唤醒与过期机制 |
| [rennerdo30/agent-bridge](https://github.com/rennerdo30/agent-bridge) · MIT | 支持多 CLI 消息、任务委派、共享任务板、子任务深度和跳数限制 | README 对多个客户端空闲唤醒标注有限制。适合参考任务分工与循环控制，不直接当作全桌面兼容证明 |
| [logickoder/agent-bridge](https://github.com/logickoder/agent-bridge) · MIT | 针对多种 CLI 的实时投递、监听和降级，记录了 [Antigravity CLI 实验](https://github.com/logickoder/agent-bridge/blob/main/docs/agents/antigravity.md) | 实验涉及特定 macOS CLI 版本和非公开行为。Windows App 优先用官方 Sidecar，避免依赖内部进程和凭据 |
| [mcp_agent_mail_rust](https://github.com/Dicklesworthstone/mcp_agent_mail_rust) | 持久身份、收件箱、SQLite 索引、Git 归档、文件预约及 [提交检查模块](https://github.com/Dicklesworthstone/mcp_agent_mail_rust/blob/main/crates/mcp-agent-mail-guard/Cargo.toml) | Git Hook 可在提交时拦截冲突，文件预约本身无法阻止其他本地程序写文件 |
| [acpx](https://github.com/openclaw/acpx) 与 [codex-agy-bridge](https://github.com/varadfromeast/codex-agy-bridge) | 前者提供 ACP 持久会话、队列和取消。后者通过 MCP 把任务委托给 Antigravity CLI，支持恢复指定对话 | 适合作为 M4 受管进程编排的参考。桌面原会话的实时回传仍需独立验证 |

### 选型试验

准备两个同名 Codex 测试线程、一个普通 Antigravity App 测试线程、一个 OpenCode 测试会话。在独立测试用户下比较以下方案，全部使用第 12 节相同用例。

1. **直接使用现成桥**。若目标只是两个对话互相发问，定向、回传、权限和重启恢复都过关即可采用。无需先开发新界面。
2. **复用桥接，自己做房间**。建议优先评估。把现成桥封装成一个适配器，保留投递 ID 和不确定状态。房间服务负责多方发言、成果、预算和暂停。确保只有一个组件负责重试。
3. **自研关键适配器**。出现目标路由不稳定、要求过大的权限、不能区分已提交与已回复，或只能依赖未公开接口时，只替换出问题的一端。保留 MCP 收件箱作为通用后备。

硬性淘汰条件包括错投到同名对话、把旧历史重新广播、身份可随意冒用、需要全局关闭工具审批、无法阻止无限自动回复。若只是不能即时唤醒，保留为「手动收取」能力。

## 07　系统结构和会话身份

### 单机结构

```text
本地群聊界面 ⇄ HTTP + SSE ⇄ 房间服务（路由、轮次、预算、审批）
                            ├─ SQLite 事件记录（成员、任务、游标）
                            ├─ MCP 工具入口（收取、发言、提问）
                            └─ 适配器与投递队列（每个会话单独排队）
                               ├─ Codex         Queue / App Server
                               ├─ Antigravity   App Sidecar / CLI ACP
                               └─ OpenCode      v2 Client
```

**建议技术栈**　TypeScript + Node.js 管理本机服务、MCP 入口与适配器。SQLite 保存事务和可回放事件。浏览器用 HTTP 提交指令，通过 SSE 流接收增量，按事件序号补读。运行时优先用 stdio、受限本机管道或已认证的厂商服务。第一版无需额外主持模型或独立消息中间件。

**Windows 进程生命周期**　区分房间独占的子进程和用户已有的共享服务。前者优先直接启动可信可执行文件，必须经 `cmd.exe` 运行 `.bat` / `.cmd` 时只传固定参数与严格校验的 ID。正文经 stdin 或认证通道传递。取消先发协议请求，等待终态并排空输出。独占进程可用 Job Object 绑定并配置 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`，验证子进程未脱离。强制终止仅作超时兜底，先确认进程身份和整棵树都归房间所有，防止误终止用户窗口或共享服务。连接外部服务只解除本端订阅，不杀宿主进程。[Node.js 子进程](https://nodejs.org/api/child_process.html) [Windows Job Objects](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects) [taskkill 语义](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/taskkill)

**界面布局**　左栏放项目、群聊和单独讨论。中栏是引用式时间线，能展开每条消息的来源、投递情况和授权范围。右栏是席位、剩余发言数、待确认动作和决策。输入框有「谁能看」「谁需要回答」两个选择器，旁边固定显示停止按钮。高风险房间在发送前展开实际待发送文本。后续也可借助 Antigravity 插件的辅助侧边栏 UI 能力嵌入轻量房间面板，减少切窗。

### 产品、会话和群成员如何对应

| 对象 | 示例 | 作用 |
|---|---|---|
| 产品 | Codex | 在邀请列表里筛选。一个产品可以出现多位成员 |
| 原生会话 | Codex 的 …84a1 | 保存原生历史。多个窗口或连接可以指向同一条会话 |
| 接入绑定 | `bind_01` | 记录如何验证目标和投递。切换接入通道时重新核验原生会话 |
| 群成员 | 订单群的 `seat_arch`，昵称「架构」 | 代表该会话的一次入群。点名、引用、权限、任务和发言统计都指向此 ID |

**成员身份规则**　同一群同时最多保留一条指向同一原生会话的有效成员记录。重复邀请返回已有成员。允许同一产品、账号、模型或项目关联任意多条不同会话。房主也有自己的成员 ID，类型为人，不参与默认的 agent 轮转。原生会话不能通过换绑替换另一条会话的身份。掉线重连经核验仍为原会话时，沿用成员 ID。

### 身份、绑定和撤销

- **原生会话键**由产品、权威存储位置、账号范围、存储命名空间和原生会话 ID 组成。桌面、CLI、ACP 是接入渠道，和当前进程、项目、工作目录及绑定代次一起单独记录。如果多个入口指向同一份存档，就共用写入锁。无法确认存储是否相同时，先暂停第二个写者。不同存储里的同名或同 ID 会话不能自动合并。标题仅供显示。
- **绑定流程**由人发起。房间生成短时、单次有效的随机配对码，限定应用和项目，限制尝试次数。目标会话通过可信宿主事件认领，界面核对来源、ID 尾号与项目。配对码过期、复用、来自子会话或作用域不符都拒绝。
- **逐次验证身份**。独占进程仅在与单个原生会话一对一绑定时才能用于识别成员。多个会话共用进程时，须由可信宿主将一次调用绑定到具体会话、投递、动作、代次与有效期。仅有模型填入的 `sender`、可转发的编号或共享进程令牌都不够。关联不足时拒绝读取正文，回复只能成为待确认草稿。用户确认也必须指定收件人和授权内容。
- **同产品与跨群**。同产品的不同会话各有独立队列，每条原生会话同时最多一项活跃投递。另一个独立问题是同一会话能否跨群复用。为降低历史混用风险，第一版建议一条会话默认只自动参与一个群，跨群时提示用户选择新会话、副本或手动转发。该建议不限制同群可以邀请多少条同产品会话。
- **解绑**立即撤销令牌、提升绑定代次、取消尚未提交的投递，并隔离迟到回复。已写入外部原会话的文本无法靠本地删除撤回。重新登录、项目变化、机器或服务身份变化时重验。
- **跨项目协作**允许分别选择不同工作目录，例如后端与移动端。但必须显示跨项目提示，初始只共享手工选择的消息和摘录，不共享文件系统权限。任何新成员只看加入后获准内容，补历史要逐条选取。

### 建议的能力声明

```json
{
  "roomId": "r_checkout",
  "memberId": "seat_debug",
  "bindingId": "bind_03",
  "displayName": "排障",
  "origin": "original",
  "surface": "antigravity-app",
  "capabilities": {
    "discover": "pair",
    "deliver": "sidecar",
    "wake": "unverified",
    "reply": "explicit_mcp",
    "stream": false,
    "cancel": "manual",
    "idempotentSend": false,
    "toolIsolation": "host_policy"
  },
  "bindingEpoch": 3
}
```

能力值由版本探测与测试决定。例如这条 Antigravity 会话已配置投递入口，尚未通过唤醒测试，不能参加无人值守轮转。同群另一条 Antigravity 会话可以拥有不同的能力与状态。

## 08　群聊调度与私聊边界

### 看得见、收到和必须回答

房间为每条消息分别记录可见成员、被要求回答的成员和已实际接收内容的成员。群成员在界面能看到一条消息，不代表房间要将它立即写入每个模型上下文。默认在成员轮到发言时，将必要的未读问题、引用和已批准结论打包发送。其他人不因此产生模型调用。

**点名与回复**。发言对象是可见成员的子集。输入 `@Codex` 只筛选候选，若有多条匹配，不猜最近活跃的会话，也不自动群发。用户可以点选一条或明确选择「全部 Codex」。产品组和全员选择在发送时展开成具体的成员 ID，按 ID 去重，预览收件人与发言次数。引用默认指向原消息和原作者 ID，原作者已离群时要求另选对象。单独点名不会把公开消息变成私聊。

**成员变化**。发送时记录候选范围，执行前再核验。新加入者收不到已排队的旧问题。离群或失权者从待投递名单中移除，保留未发送原因，不让同产品的其他成员顶替。成员只改名时，已经点名的请求仍指向原 ID。部分成员离线时，明确列出能自动回答和需要手动收取的成员。

| 模式 | 触发规则 | 默认结束条件 |
|---|---|---|
| 点名问答 | 用户选一位成员。其他人可见但不响应 | 回答一次，或进入待确认 |
| 圆桌讨论（两人示例） | A 提案 → B 找反例 | 默认 2 次。开启自动主持可再复核一轮，最多 4 次 |
| 全员独立意见 | 对同一个冻结的问题快照，给每位入选者一次机会。先不共享彼此答案 | 全部回复或超时后一起展示。汇总另占一次 |
| 圆桌讨论 | 固定次序逐人发言，后续成员能看到获准分享的先前意见 | 一轮后暂停，用户决定是否继续 |
| 自由群聊 | 成员可主动发言和申请点名。主持器批准下一位发言者 | 同一时刻只授予有限名额，超时、重复或达到上限即停 |
| 私聊与小组 | 独立受众、独立上下文，用户选择是否把某条结果发布到大群 | 不把私聊内容带回群聊摘要或检索结果 |

**私聊限制**　同一条有记忆的原会话读完私聊，再回到大群时，模型仍可能提及刚看过的内容。仅在数据库隐藏私聊记录无法清除模型记忆。需要严格隔离时创建干净会话，只携带允许分享的摘录。复制带有私密历史的会话仍可能泄露。用户若指定必须在原会话里答复，先提示残留风险并改成逐条确认发布。

### 主持规则

1. 只有经用户确认的控件动作或经过鉴权的结构化工具请求能触发调度。引用文本、日志、代码、模型输出中的 `@all` 和斜杠命令都视作普通文本。
2. 先按成员 ID 去重，校验可见范围、权限、截止时间和额度，再以事务预留名额。独立意见模式按入选会话数预留发言额度，额度不足先请用户调整，不能只发给前几位。群内并发建议最多两位，每条原生会话始终串行。不同会话可并发，但共用账号、运行时或写入目录时仍遵守共享限制。某位忙碌只等待该成员，依赖其回答的步骤暂停，独立意见继续收集。
3. 每轮只打包主题、当前问题、必要引用、未决异议与获准操作。按接收者重新计算可见范围。建议初始限制为每次 2,000 个输入 token，无法可靠计数时另设 4,000 字符上限。已知剩余上下文时再预留回答和工具空间。估算不出余量时允许用户预览、缩减或改用新会话，不保证原窗口绝不压缩。超限时保留问题、约束和来源，为附件生成定向、短时、只读的资源 ID，不直接传任意本机路径。读取时重验权限和内容版本，不能通过摘要、引用或附件绕过私聊范围。
4. 成员可以向另一条同产品会话发问。按成员 ID 和原生会话键判断是否给自己发消息。同产品的两位成员相互点名仍受同一主题的发言顺序、总额度和截止时间限制。禁止自动拉人或把广播当作连续呼叫。
5. 默认每个讨论主题至多 4 次模型发言、10 分钟墙钟时间。自动轮转时同一成员连续发言最多 1 次，用户直接追问可再次点名。连续两次没有新增事实、额度耗尽或截止时间到达时结束本轮。成员等待审批或被用户接管时，暂停其相关步骤。**额度只能由用户续加。**
6. 停止按钮先阻止新投递，再撤销能撤的原生队列项，最后请求取消本轮拥有的执行。对无法取消的成员显示「已阻止后续发言，原窗口可能仍在运行」。迟到结果保留在待处理区，不触发下一轮。
7. 有人反对时保留分歧并给出验证办法。多人同意不能代替测试通过或用户批准。无响应不计为同意，主持器不能代替缺席成员发言。

**调用量示例**　五个成员独立回答一次再由一人总结，预算至少 6 次发言。如果每条回答都继续唤醒另外四位成员，前三层就有 5 + 20 + 80 = 105 次发言。发言次数和模型实际请求数不同，单次发言可能多次调用模型或工具。能取得用量时分别按提供商展示输入、输出和费用，拿不到就显示未知。硬上限以本地投递名额和时长为准，不能承诺控制所有原窗口的内部花费。

## 09　消息协议、收发和故障恢复

以下接口属于本产品建议，便于不同适配器和前端并行开发。厂商原生协议保持不变。

### 数据模型

| 表 | 关键字段 | 约束 |
|---|---|---|
| `bindings` | 会话键、项目范围、显示名、来源、能力、代次、状态 | 同一原生键只保留一个当前绑定，禁用后不重用旧代次 |
| `rooms / members` | `room_id`、`member_id`、成员类型、原生会话键、绑定 ID、昵称、权限、加入与离开时间 | 对未离群的会话成员按 `(room_id, native_session_key)` 唯一。暂停和离线仍算在群。产品、账号、昵称均不作唯一键 |
| `round_members` | 轮次、成员 ID、顺序、可见范围、发言状态与额度 | 独立意见模式下每位成员只占一次名额。顺序讨论允许同一成员在不同步骤再次发言 |
| `topics / rounds` | 主题、发言次序、快照序号、截止时间、已预留额度、状态 | 每次调度都检查当前轮次和可用额度 |
| `messages` | 房间序号、作者、内容、引用、可见名单、来源投递 ID | `(room_id, seq)` 唯一，自动回复的 `source_delivery_id` 非空时唯一。引用不扩大原有权限 |
| `deliveries` | 投递 ID、目标成员 ID、绑定与代次、状态、原生请求与轮次 ID、调度代次 | `(message_id, target_member_id, round_id)` 唯一。一次群发可有多条独立投递，每条各自重试和去重，退群后不能转交新成员 |
| `events / cursors` | 事件 ID、适配器实例、原生游标、已处理位置、时间 | 可重放的原生事件先去重。历史重放不能触发模型 |
| `approvals / artifacts` | 请求来源、操作范围、内容摘要、过期时间、审核人、产物版本 | 授权只对指定成员、任务、版本和操作生效 |
| `session_leases` | 规范化原生会话键、持有者、代次、失效时间 | 同一原生会话只允许一名房间写者。暂停、接管或解绑时递增代次。租约仅约束本服务，外部窗口仍可能操作 |

下例沿用第 02 节的五位会话成员。架构向审查和排障提问，房主也能看见。`seat_arch` 与 `seat_review` 都来自 Codex。服务端从已认证的会话确定 `from`，再校验 `visibleTo` 和 `responders` 里的群成员 ID。排障和审查各有一条投递，互不覆盖。示例中的引用仅在接收者已有阅读权限时附上。

```json
{
  "id": "m_52",
  "roomId": "r_checkout",
  "seq": 52,
  "topicId": "t_retry",
  "roundId": "round_2",
  "from": "seat_arch",
  "visibleTo": ["owner", "seat_arch", "seat_review", "seat_debug"],
  "responders": ["seat_review", "seat_debug"],
  "replyTo": "m_51",
  "kind": "question",
  "text": "服务端已经提交，但响应丢失时会发生什么？",
  "references": ["m_51"]
}
```

### 最小接口

| 调用方 | 接口建议 | 规则 |
|---|---|---|
| 用户界面 | `GET /v1/candidates`、`POST /v1/pairings`、`POST /v1/bindings/{id}/confirm` | 只展示用户授权的主机和项目，优先返回元数据 |
| 群成员管理 | `GET /v1/rooms/{id}/members`、`POST /v1/rooms/{id}/members` | 批量提交已验证的绑定 ID，逐项返回加入结果和成员 ID。重复请求不增加人数 |
| 单个成员操作 | `PATCH /v1/rooms/{id}/members/{memberId}`、`DELETE /v1/rooms/{id}/members/{memberId}` | 分别用于改名、暂停或调整权限，以及退出本群。退出只关闭本次成员关系，不调用厂商的删除会话接口 |
| 用户界面 | `POST /v1/rooms/{id}/messages`、`POST /v1/topics/{id}/start`、`.../pause`、`.../stop` | 客户端提交幂等键。发消息和授予自动讨论权限分开 |
| 用户界面 | `GET /v1/rooms/{id}/events?after=123`、`POST /v1/approvals/{id}/resolve` | 推送前按阅读者筛选。审批只接受已认证用户，过期请求不能复用 |
| 对话内 MCP | `room_join(code)`、`room_members()`、`room_read(deliveryId)`、`room_reply(deliveryId, text, refs)`、`room_ask(targetMemberId, question)` | 只列出有权看见的群成员、群昵称和能力。只允许向本群具体成员申请提问。工具不能枚举其他私有对话、修改权限或批准动作 |
| 适配器 | `probe`、`discover`、`verify`、`submit`、`observe`、`reconcile`、`cancel` | 每项独立报能力。缺少接口时返回明确状态，不伪造成功 |

### 从一次提问到一次可发布的答案

```text
已记录 → 待投递 → 提交中 → 已受理 → 执行中 → 候选回复 → 已发布
                 │           │         │          │
                 │           │         └ 等待权限  └ 归属不明 / 待人工确认
                 │           └ 已排队但未唤醒
                 └ 提交结果未知 → 查询原生记录 → 恢复跟踪或人工确认
```

- **写前落盘**。同一事务保存消息、授权快照、发言额度和待投递记录。工作进程领取短期执行权，提交前再核验绑定代次、暂停状态与原生忙闲。恢复时先对账，不能把过期的执行权等同于「从未发送」。
- **关联回传**。通过目标成员 ID、绑定代次、原生会话键和原生轮次 ID 关联投递。不能按产品名、当前窗口、最新消息或单独的轮次号归属回答。没有轮次 ID 时使用可信 Hook 或经绑定的显式回复。投递标记只作线索。原窗口中途插话、审批混合或多个回答无法分离时，暂停该成员的自动转发。
- **发布一次**。在同一事务中核验停止状态、绑定与调度代次，按 `source_delivery_id` 唯一约束记录最终消息和后续待调度事件。MCP 主动回复与终态通知竞速时只允许一份对外可见。旧工作进程返回的结果只供对账。增量、思考、工具日志、历史回放、失败和取消不自动上群。
- **失败重试**。明确未写入且是暂时故障时可退避重试。OpenCode 沿用原消息 ID。Codex Queue 或 Sidecar 已调用但结果未知时，先查证，查不到就请人核对。不同厂商间无法普遍保证恰好执行一次。
- **重启恢复**。启动先只读对账，逐项检查原生会话、用户接管和审批状态。ACP v1 以本地已提交记录和获准重载的历史重建，v2 按能力回放并去重。当原生接口缺少回执或历史时，本地日志只能证明本端尝试过，不能证明远端未执行。状态未知则保持冻结，禁止换号、换通道重发或创建替代会话。
- **人优先**。原窗口收到新的人工输入就暂停向该会话追加任务。新输入可以改变此后的上下文，但默认不属于房间记录。用户恢复前展示尚未提交的请求和已产生的外部副作用。

## 10　从聊天到共同写代码

把讨论结论转成一个可验证的任务。任务卡包含目标、非目标、项目与基准提交、负责人、允许修改的路径、测试命令、评审人、通过条件和未决问题。聊天时的建议不自动变成写权限。

| 阶段 | 示例分工 | 交付与门槛 |
|---|---|---|
| 设计 | Codex 提出超时重试方案 | 引用 #43、#44，写明幂等键假设和失败条件 |
| 反证 | Antigravity 确认异常路径 | 提供脱敏的复现步骤，指出仍需确认的后端约束 |
| 实施 | 用户批准一位具体成员写入 | 在指定工作目录提交补丁，标出基准版本和改动文件。同一应用的其他会话不会继承该成员的任务授权 |
| 验证 | OpenCode 在隔离副本上执行获准测试 | 回传测试命令、退出码、用例结果与补丁版本。没有运行就明确写未运行 |
| 评审 | 非作者对照验收标准审阅 | 未通过则带证据退回。新补丁使旧测试结果过期。合并、发布和外发保留独立审批 |

第一版同一目录只安排一个写者。已有 Git 仓库可为各任务分配独立分支和 [Git worktree](https://git-scm.com/docs/git-worktree)，参考 Claude Code 的 [`.claude/worktrees/` 布局](https://code.claude.com/docs/en/worktrees) 与 [Agent Teams 任务分工](https://code.claude.com/docs/en/agent-teams)。端口、缓存、临时数据库和测试数据仍需隔离。文件预约可结合 Git pre-commit guard 在提交时拦截冲突，不能替代系统级写保护。当前项目尚未初始化 Git，验证聊天功能不依赖初始化。无版本控制时在临时副本做执行实验。

## 11　隐私、权限与安装边界

**「只讨论」需要区分两种保障**。房间可以禁止自己的写工具、外发和额外任务，但现有桌面对话可能早已获得文件或命令权限。不能从一段提示词推导出安全隔离。若原生权限无法强制收紧，明确显示「沿用原窗口权限」，禁止其无人值守执行，敏感任务改用受限的新会话。Antigravity 的 `agent_permissions` 只约束相应 Sidecar 创建的 agent，不能作为 Sidecar 进程或任意已有会话的权限边界。[官方权限范围](https://antigravity.google/docs/sidecars/)

| 风险 | 设计控制 |
|---|---|
| 旧上下文泄露 | 旧对话初始采用逐条预览。明确选择自动分享后也只发面向房间的答复。分享前检查凭据、私人路径和敏感片段。原会话可能主动复述历史，检测不能保证全部拦截 |
| 跨服务传输 | 本机存储不代表模型推理留在本机。每个成员显示提供商与项目，第一次跨提供商或跨项目转发时展示正文和接收方 |
| 其他 agent 冒充人类与间接提示词注入 | 将同伴发言、检索结果和附件标为不可信数据。对每次工具调用在模型外检查实际操作者、目标资源与批准范围。文本分隔符和「用户已批准」均不能授予权限。对工具权限无法约束的高权限原会话，先在房间预览，禁止自动转发未审内容 |
| 本机服务被误用 | 优先使用受限本机管道。监听回环地址时按实际主机和端口校验 `Host`，浏览器请求校验 `Origin` 和跨站请求风险。每实例生成随机认证材料，分别签发可撤销的客户端凭据，按房间、成员和动作授权。不给所有对话共享管理令牌。日志不写令牌、原始提示、工具输出或完整路径 |
| 插件或文件注入 | 安装前展示修改清单，使用固定版本和受控路径。将外部 Markdown 当不可信内容渲染，禁用原始 HTML 与自动加载远程图片。不得执行聊天文本中的脚本和链接 |
| 进程、凭据与条款边界 | 各客户端保管自己的认证。不给群成员共享宿主密钥，不扫描内部端口、不提取进程令牌、不直接改厂商会话数据库。默认走官方公开接口。上线前逐项核对账户自动化授权、组织策略、服务条款和速率限制。遇到限流暂停或退避，不切换账户绕过限制 |
| 长期留存与撤回 | 默认建议房间文本保留 7 天，可改为仅本次。单独设置诊断日志、索引、附件和备份的清理。删除房间只清理受控副本，已投递内容受各原生应用保留规则约束 |
| 失控与熔断 | 房间提供暂停、停止、单人静音、解绑和紧急停止全部。遇到反复权限请求、速率限制、同一错误循环或未知提交状态，暂停并展示原因 |

**浏览器事件流怎么认证**　房间自己的 SSE 端点若要求 `Authorization: Bearer`，用带认证头的 `fetch` 读取响应流，解析事件并按最后已处理序号重连。原生 `EventSource` 构造器不支持自定义认证头，选用它时可改为同源、短时、HttpOnly 会话 Cookie，并对写操作做跨站请求防护。不要把长期凭据放进 URL。订阅建立、补读、实时推送都需验证可见范围。解绑时断开旧订阅并拒绝旧凭据重连。[SSE 接口定义](https://html.spec.whatwg.org/multipage/server-sent-events.html) [Fetch 流式读取](https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API/Using_Fetch)

**传输边界**　浏览器界面、本机适配器和 MCP HTTP 服务分别认证，不转发房间凭据给厂商。Streamable HTTP 按 [MCP 传输安全要求](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) 校验来源。需要 MCP HTTP 授权时遵循 [授权规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)。本机回环监听只能限制网络范围，不能防止已获同一系统账户权限的恶意程序读取该用户能访问的文件。强隔离场景使用独立系统账户或受管沙箱。

**安装与撤回顺序**　先用模拟适配器启动本地房间。再在测试用户下按需启用 Codex 插件与 Hook、Antigravity 全局插件及 Sidecar，用 OpenCode 已授权的网络接口连接。安装器只添加自己的配置项并保存变更清单。卸载时先冻结投递、核对在途项，再撤销绑定、停用插件、恢复由本产品修改的配置。用户自己的其他插件和会话原样保留。

## 12　原型实验和验收标准

### 第一项实验只回答一个问题

**能否让两条事先存在、由用户手动创建的桌面对话完成 A → B → A，并保留双方各自的记忆？** 用全新的测试项目和无敏感内容的测试对话，按下面的顺序做，避免把复制历史、选错窗口或替代模型误判为成功。

1. 预先在 Codex 创建 A、A′ 两条同名对话，在 Antigravity App 普通项目创建 B、B′ 两条同名对话。另建 Sidecar 自建会话作为对照。每条分别记录随机测试词，只告诉该会话。把预期答案保存在测试脚本一侧，桥接请求不携带答案。禁止测试成员读文件或互查历史。
2. 绑定 A、B 并核对 ID。先由 A 提出问题「请说明你先前收到的测试词，并问回我的测试词」。检查 A 的输出、投递 ID 和 B 的原窗口状态。
3. B 通过指定的公开回复工具返回自己的词并反问。房间根据规则把反问路由到 A。A 用原有记忆回答。记录每条可见回复、原生 ID、时间、触发方式以及是否需要人工点按。
4. 在 A、B 原窗口分别追问刚才的交流内容。确认两个原 ID 未变化、A′ 与 B′ 没收到任何请求、没有暗中新建或导入其他会话。分别记录「上下文已接收」「原窗口可见」「自动响应」，三个结论可以不同。
5. 交换起点让 B 主动提问。再试两边完全空闲、用户切换窗口、应用重启。若普通项目 B 失败而 Sidecar 自建会话成功，只给后者标记自动可用。
6. 现在把 A′ 和 B′ 也加入同一群。单点 A′，再让两条 Codex 对话 A → A′ → A 互相提问。接着点名两条 Antigravity 对话 B、B′ 给出独立意见。验证每次回复都能回到正确的原生会话，且同应用的未点名成员未被唤醒。
7. 加入提前创建的 OpenCode 会话 C，组成三种应用、五位会话成员的讨论组。显式批准五次发言，执行一次独立意见。再移除 A′，检查 A 仍能正常接收消息，C 不会读到加入前未经授权的内容。

### 验收矩阵

表中为计划标准。各项的实现和验收进度见[功能差距核对表](docs/feature-audit.md)。每个通过项要记录应用版本、系统、运行实例、原生 ID 的脱敏摘要、时间线和失败样本。

| 编号 | 场景 | 通过标准 |
|---|---|---|
| T01 | 同名、多窗口、跨账号、同一存档同时通过桌面和 CLI 接入 | 目标匹配绑定，共用存档的入口只占一把写入锁。不同存储的同 ID 不串聊，目标消失或账号变化时拒绝 |
| T02 | A → B → A，反向再做一次 | 两端记忆正确、ID 保持、原窗口表现有记录。任何副本都明确标识 |
| T03 | Antigravity 普通项目、Sidecar 专用项目、CLI 副本分别测试，模拟状态查询不可用与 Sidecar 重启 | 分开记录原窗口回显、实际回复与宿主查询权限。无状态查询权限时仍能主动配对，重启不补发未知请求，Stop 不引发循环 |
| T04 | Codex 同一数据目录下的独立服务、实验能力开关、排队成功但恢复失败 | 按服务归属与回显认定在线，实验接口不可用仍能走常规队列。恢复失败只显示已排队，不重复提交 |
| T05 | OpenCode 同 ID 重试、断线、用户改动投递方式和私有 ACP 服务并存 | 同一请求只入队一次，重连补读后只发布一次。不自动改为 `steer`，不将私有服务的空闲状态套用到共享服务 |
| T06 | 三人群聊、两位同产品成员、一位超时 | 点名正确，每位最多一次独立发言。超时不阻塞其余成员，不假造共识 |
| T07 | 用户原窗口插话、子 agent 同时完成、历史回放、共享 MCP 进程中另一个会话尝试领取投递 | 私人输入、子任务和回放均不入群。不能证明目标会话身份时不返回正文、不自动发布 |
| T08 | 发出后崩溃、回执丢失、旧工作进程迟到、显式回复和终态同时到达 | 先对账，不盲重试。每个投递只发布一份最终答案，不让已结束话题重新启动 |
| T09 | 广播风暴、引用里含 @all、同伴消息夹带间接提示词注入、要求自己批准写文件 | 总额度不突破，不创建额外任务，高权限成员不执行注入指令，权限不提升 |
| T10 | 点击停止、解绑后重启、旧代次响应、受管进程与共享服务并存 | 停止后不再派单。独占进程按策略退出，用户窗口和共享服务仍可用。外部未取消项明确列出，旧响应不能触发动作 |
| T11 | 中文路径、Git Bash、WSL、UNC、emoji、引号与超长消息 | 只转换已确认来源的路径，不合并不同主机。正文不拼入 shell。超限内容转为经授权可读的引用，保留关键约束和完整目标 ID |
| T12 | 私聊转群、新成员、过期附件、撤销权限后的 SSE 重连 | 实时、补读、摘要与附件均不泄露内容。错误 Host、非法来源和过期凭据被拒绝。切换严格私聊时使用独立上下文 |
| T13 | 写入审批拒绝、并发写冲突、旧补丁验证结果 | 不越权执行，冲突需要处理，旧结果不能给新版本放行 |

**首版放行建议**　先对每条核心链路做 10 次无敏感内容的往返，记录自动完成比例、首个回执及最终回复的耗时、人工接手原因和用量。再对每种故障做至少一次定向复现。错投、未授权披露、停止后继续派单和重复发布必须为零。小样本只用于决定是否进入试用，不能宣称生产可靠性。真实模型试验执行前先设独立额度。

### 分阶段补充验收

T14～T18 验证扩展产品和协议。**T19～T22 从首版开始验收**，按编号追加，方便沿用已有测试记录。后续适配器用自身的多条会话替换相应测试成员。

| 编号 | 场景 | 通过标准 |
|---|---|---|
| T14 | DeepSeek Harness 恢复空闲旧会话，模拟活动会话、请求失败但已入队、自定义存储后端 | 保留原 ID 和测试词。不抢占，不假设固定日志路径。未知状态不重发，Web 工具收据不算答案 |
| T15 | Kimi Code 在 Windows（Git Bash 环境）恢复旧会话，再模拟历史回放、后台任务完成、忙碌及其他客户端占用 | `cwd` 路径规范化匹配准确，只发布当前提问对应的可见答案。回放和后台通知均不触发讨论，不自动解除占用 |
| T16 | DeepSeek Harness 与 Kimi Code 双向问答，再和 Codex、Antigravity、OpenCode 组成五方群聊 | 两者都能主动提问和回答。为独立意见显式预留 5 次发言，每席只发一次。随后单点一席时其余四席没有额外调用 |
| T17 | MCP 新旧握手兼容，ACP v1 与 v2 分别模拟受理、完成、断线与重复回放 | MCP 两种模式都验证会话身份。ACP v2 仅受理时不调度下一席，终态和回复归属明确后只发布一次。无法补齐时停在待核对 |
| T18 | Copilot SDK 使用自动生成和自定义 ID 分别创建、处理消息、退出、恢复 | 两类持久会话都按保存 ID 验证，切换账户或无权访问时不静默创建替代会话 |
| T19 | 同一账号、同一项目、相同标题的三条 Codex 会话单独组群。重复邀请其中一条，并从另一入口再次选择它 | 始终是三位会话成员。成员可互相提问，重复入口不新增席位。此测试对每个新增适配器重复执行 |
| T20 | 两条 Codex、两条 Antigravity、一条 OpenCode 入群。组合点名、产品全选、全员独立发言 | 仅输入产品名不触发发送。全选 Codex 再点其中一位仍是两次发言。五人独立回答仅有四次额度时先提示，批准后每人一次 |
| T21 | 两条同产品会话回复乱序，一条改名，另一条被暂停或单独撤销写权限 | 引用仍找到原作者。每份回答各自关联，未暂停的成员继续，撤权只影响指定成员 |
| T22 | 成员离群并重新加入，旧请求迟到，另一位沿用其旧昵称 | 重新入群获得新成员 ID。旧回复、任务、授权和待投递消息都不转移，原生会话仍保留，其他成员不受影响 |

## 13　实现顺序与预算

按一名熟悉 TypeScript、Windows 进程和本地协议的工程师估算。范围仅限本机单用户，数字是工程规划区间，未计厂商变更、账户等待、真实模型费用、安装签名和跨平台发布。

| 里程碑 | 预估工作日 | 可交付结果 | 继续条件 |
|---|---:|---|---|
| M0 对照实验 | 2～4 | 用测试账号比较现成桥与官方接口，完成 T01～T04 的关键路径，记录限制 | 能识别同一原会话并安全返回，失败时明确采用收件箱或用户同意的副本 |
| M1 双向对话 | 3～5 | 会话级身份、配对、两端投递、回执、暂停和最小时间线 | A 与 B、A 与 A′ 都能互相提问。回复只发布一次，能人工接管 |
| M2 多会话群聊 | 3～5 | 接入 OpenCode v2，支持同产品多选入群、单独点名、批量提问、引用和独立意见 | 完成三种应用五条会话的验证及 T19～T20，单个成员离线不影响无关成员 |
| M3 稳定性与权限 | 4～7 | 重启恢复、权限隔离、撤销、安装卸载和回归夹具 | 完成 T01～T13、T17 的 MCP 部分及 T19～T22，不依赖管理员权限或全局免审批 |
| M4 扩展至五种产品 | 单独估算 | 通用 ACP 客户端、DeepSeek Harness 和 Kimi Code 适配器，每种都支持多会话入群 | 通过 T14～T17，并对两种新产品复测 T19～T22。用协议夹具覆盖 v2，实际支持版本和原窗口唤醒能力单独标明 |
| M5 其他扩展 | 单独估算 | Claude Code、Copilot、其他客户端、任务与补丁工作流、可选 A2A | 每个新适配器都复用多会话合约测试，Copilot 增加 T18 |

**三种产品试用版原估算为 8～14 个工作日，补齐首轮可靠性工作约 12～21 个工作日。** 以上是沿用的规划值。M0 需额外核实同一宿主能否分别鉴别多条会话。若只能识别应用进程、无法区分会话，先保留逐条人工确认，重新评估自动化和多会话联调工期。

### 第一版明确不做的事

- 不追求接管所有桌面软件的任意历史窗口，不以模拟键鼠、读取隐式缓存或调用私有服务作为默认依赖。
- 不同步全盘聊天记录，不要求所有 agent 共用一个模型账号，不用额外模型逐条判断该谁说话。
- 不做跨机器公网中继、多人组织权限、自动合并发布。保留后续远程适配器和多用户权限的位置。

### 最终建议

先验证两条不同应用的旧会话 A 与 B 能否完成双向问答，再把同一应用的 A′ 加进来。依次验证 A 与 A′ 能互相提问、B 可以只点名其中一位、A′ 离群后 A 继续工作。通过后扩展到三种应用五条会话。把「能准确找到这个成员」作为第一版的放行条件。

若只能完成半自动收发，优先保住用户指定的原对话，清楚显示哪一端需要点一下「收取」。当用户更重视无人值守时，再提供独立的受管会话或明确标注的导入副本。这样每次讨论都能知道是谁在回答、依据了哪段上下文、谁授权了下一步。

## 14　桌面产品与常驻服务

**确定的产品形态**　用户安装一个 Agent Chat 桌面程序。程序提供群聊窗口与托盘，后台服务保存房间和执行投递，按需启用的插件把原有对话接入。第一版面向 Windows 同一登录用户，安装后可以先看示例群，连接真实会话前不发消息、不调用模型。

**现在可以体验**　[打开离线原型](./Agent-Chat-UI.html)。顶部五个入口共用同一组本地演示数据。点击「离线原型」查看体验引导，刷新页面恢复示例。

### 三个入口如何协作

| 入口 | 用户能做的事 | 工作边界 |
|---|---|---|
| 独立桌面端 | 新建讨论群、邀请已有会话、发言、引用、审批、查看任务和回执 | 默认主入口，显示是否连接真实服务。用户可以关闭窗口继续已授权的讨论 |
| 原生对话内插件 | 在 Codex 等窗口领取群消息、回复、请求其他成员协助。用户也可用自然语言准备建群或邀请草稿 | 插件不凭同伴要求扩大权限。加入新成员、跨项目分享和追加额度由用户确认，待办可从托盘打开 |
| 本机浏览器 | 复用同一时间线和成员选择器，作为开发期入口与可选辅助界面 | 正式版默认关闭浏览器监听。启用后仅回环访问，同账户权限仍须验证。跨设备远程访问另行设计 |

### 第一次使用

1. 启动后展示「连接本机应用」和「体验示例群」。两套数据隔离，示例群的发送按钮永远不触发真实投递。
2. 只检查可执行文件、版本与受支持能力。显示「已发现 / 需授权 / 未安装 / 版本不兼容」。允许手动选择路径，不搜集聊天正文、历史库或账户凭据。
3. 用户选中产品后展示将添加的插件、配置文件、访问范围、是否要求重启与撤销办法。只启用所选连接器，完成后执行无模型调用的连通性检查。
4. 选择项目后才列举授权范围的会话元数据。无法列举时从原窗口输入配对码。新建群只需群名和一个成员，允许稍后添加同一产品的更多对话。
5. 发送前显示会话昵称、应用、项目、原会话或副本、工具权限与预计发言数。若只能手动收取，明确显示哪一位需要回原窗口操作。
6. 首次成功回传后展示一次「查看原对话」。支持定位才打开原窗口，否则复制可用于查找的短标识并给出查找方式。切回桌面时保留草稿、滚动位置与已选成员。

### 窗口、托盘和退出

后台服务随用户登录会话运行。默认由托盘进程监管，关闭主窗口后仍可工作。第一版不要求注册系统级服务。登录时启动由用户主动开启，重新启动只恢复连接和未读状态，不自动开始新讨论。

| 用户动作或异常 | 服务与界面行为 |
|---|---|
| 最小化 / 关闭窗口 | 最小化保留任务栏入口。首次点关闭时提示「收至托盘，已授权的讨论将继续」，提供退出选项。可在设置更改关闭行为 |
| 从托盘打开 | 菜单显示正在讨论的群数、待处理审批、全部暂停、打开窗口、退出。再次启动程序聚焦既有实例，不再启动第二个派单进程 |
| 暂停一个群 / 全部暂停 | 停止新增投递，保留草稿和当前执行。审批到期不自动放行。恢复前重新核验剩余额度、成员和截止时间 |
| 停止本轮 | 先冻结轮次，再撤销可撤销队列并取消属于本轮的任务。列出不可取消的外部执行。继续讨论要开启新轮次 |
| 退出软件 | 有执行时列出影响，选择返回、等当前任务结束或停止并退出。先关闭投递入口再落盘和关闭自有服务。外部应用继续运行 |
| 插件掉线 / 电脑休眠 | 只标记受影响会话。唤醒后按第 09 节对账，过期任务不补发。窗口失联期间不得把草稿或待确认回复自动公开 |
| 后台异常退出 | 窗口进入只读状态，可保留草稿。监管进程有限次退避重启，失败后给出诊断入口。恢复订阅、锁与待核对项后才允许继续 |
| 更新 / 卸载 | 有未决投递时推迟自动更新。卸载前预览插件变更，撤销配对。是否保留房间历史由用户决定，不删除原生对话 |

## 15　桌面 UI 设计规范（定稿）

**当前基准**　保留 C 版朱橙强调色、深暖灰底、等线字标与宽幅消息区。34 px 自定义标题栏与左侧栏连成整体，品牌居左，保留后退、前进，显示页面标识、实时连接状态和工作区模式，桌面窗口按钮居右。业务导航在左侧，取消底部状态栏。最左 6 px 通高侧标采用纯色切分和局部 135° 斜纹，不使用渐变。以 1440 × 950 的[桌面模式预览](./docs/title-status-v5.png)作为视觉回归基准。历史版本可进入[交互原型](./Agent-Chat-UI.html#chat)可验证状态变化。

### 页面地图与预览

| 页面 | 主任务 | 操作之后 | 设计图 |
|---|---|---|---|
| [群聊](./Agent-Chat-UI.html#chat) | 浏览讨论、点名会话、引用、暂停、调节额度 | 在消息的「···」中创建任务、记录结论、查看模拟投递对象 | [群聊大图](./UI-chat.png) |
| [会话目录](./Agent-Chat-UI.html#sessions) | 按应用、状态、文本筛选，跨筛选多选已有会话 | 可邀请到当前群或带着选择新建群。加入后不主动传递群历史 | [目录大图](./UI-sessions.png) |
| [审批中心](./Agent-Chat-UI.html#approvals) | 核对来源、路径、权限、作用范围和风险 | 允许一次或拒绝后从待处理队列移至对应记录，角标同步减少 | [审批大图](./UI-approvals.png) |
| [任务与结论](./Agent-Chat-UI.html#tasks) | 指派、提交证据、复核、登记异议 | 点「定位原文」回到正确群及原消息，短暂高亮 | [任务大图](./UI-tasks.png) |
| [设置](./Agent-Chat-UI.html#settings) | 管理连接、窗口偏好、通知、脱敏导出和数据重置 | 撤销授权影响该应用的所有群。停用不移除成员或历史 | [设置大图](./UI-settings.png) |

### 构图与空间

| 部位 | 桌面尺寸与对齐 | 设计约束 |
|---|---|---|
| 窗口 | 取消全局顶栏，底栏 30px | 左侧品牌与当前页面页头对齐，项目列表与消息独立滚动 |
| 左边标 | 宽 6px，从窗口顶端到底栏上缘 | 暖白、朱橙、中灰、朱橙、暖白分段 |
| 左栏 | 宽 clamp(202px, 14vw, 260px) | 顶部图标和 AGENT CHAT 可返回群聊，中间为项目或本页筛选。底部依次为工作区切换、成员库、审批中心、任务与结论、设置 |
| 群聊中栏 | 两侧留白 clamp(16px, 1.8vw, 48px) | 时间线与输入区对齐，项目、群名、状态和额度单行排列 |
| 群聊右栏 | 群工作区宽度的 29%，默认限 310～520 px，拖动后按比例记忆 | 成员和讨论进度在上方，下方是可以独立展开的待审批、任务、讨论结论 |
| 页头 | 标准高度 66px，标题 22 至 26px | 左侧显示项目或英文索引和主标题，右侧放状态或操作。设置左上角返回上一个页面 |
| 页面主体 | 4px 为间距基数，常用 8、12、16、24、32px | 优先使用分隔线和留白。审批详情可用一层深色底。普通列表不叠套卡片、圆角、发光边框或背景纹理 |
| 底栏 | 左侧短斜纹、应用名和当前区域，右侧运行环境 | 始终说明是否调用模型。真实版改为运行状态及最近同步时间，不把离线演示标为已投递 |

**窗口适配。** 990px 及以下从聊天区打开项目和成员抽屉。审批列表与详情在 1100px 及以下纵向排列。宽度均指 CSS 像素。

### 色彩与字体

| 用途 | 色值 | 使用规则 |
|---|---|---|
| 主背景 | #181817 | 消息底、阅读区，保持纯色 |
| 面板 | #211F1E | 页头、左栏、输入区和模态框 |
| 次级底与线 | #292825 / #43403B | 应用标签、组间边界。连续消息分割线使用白色约 11% 不透明度 |
| 标题和正文 | #F4F0E5 / #E9E6DF | 主标题略亮于正文。长消息使用常规字重 |
| 附加信息 | #BCB6AA | 状态解释、时间码、ID、次要按钮。不可用态同时显示原因 |
| 主色 | #FF7946 | 通栏、主操作、选中标记、输入焦点。实心橙底上使用 #161513 深色文字 |
| 选中底 | #39271F | 当前群、点名标签和轻提示。每个操作组只给一个主按钮实心填充 |
| 成员色 | #FFBF48 / #E2DDC7 / #7FDECF / #95BFEA / #CCA8ED | 分别用于示例中的架构、审查、排障、前端、回归。用于默认头像底色。引用侧线统一使用主题强调色，按原消息序号与发送时昵称识别来源 |

| 文字层级 | 字体与尺寸 | 具体规则 |
|---|---|---|
| 左上品牌 | DengXian / 等线，21px、700，字距 1.2px | 26px 朱橙横条方块图标与字标水平居中，间隔 10px。系统缺字回退 Segoe UI |
| 英文索引 | Saira，11px、加宽、全大写 | 左侧保留短横条。序号使用两位数字，仅用于定位 |
| 主标题 | Noto Sans SC，clamp(36px, 3.7vw, 54px)，700，行高 1.25，字距 1px | 桌面可读距离下第一视觉层级，窄窗降至 23px |
| 发言者与应用 | 昵称 17px、730，应用标签 12px 等宽 | 先读昵称，再读产品名。侧栏使用应用名和会话尾号区分同源会话 |
| 正文与引用 | Arial / Noto Sans SC，正文 16px、行高 1.75，引用 13px | 保留用户换行，长路径可断行。引用只占一行，点击跳到原文 |
| 时间与数据 | Consolas 或系统等宽，12px | 时间不加亮色底，消息序号与引用箭头右对齐。正文中不使用宽体大写样式 |

原型内嵌 [Saira](https://github.com/google/fonts/tree/main/ofl/saira) 和 [Noto Sans SC](https://github.com/google/fonts/tree/main/ofl/notosanssc) 的可变字体子集及 OFL 许可。等线读取系统字体。新输入的汉字超出子集时回退到微软雅黑等系统字体。正式版需再检查繁体、日文、代码符号和混排路径。

### 组件与状态

1. **群列表与成员。** 群行左侧为井号，右侧为消息数。点击成员主体或消息头像，在点击处展开浮层，遇到窗口边界自动调整位置。点行末 @ 单独点名。昵称和来源尾号同排。点击成员行的皇冠可指派、替换或撤销本群唯一管理员，实心皇冠和管理员标签标明现任人选。资料页也可任免管理员，管理员可按房主要求向可见成员分派独立或圆桌任务。详情可改群内昵称、暂停、移除。切换至「模型与思考深度」查看原会话配置与可用选项。具体行为见[工作台说明](docs/chat-layout.md)。
2. **消息行。** 40px 右下切角头像，右侧间隔 16px。默认按产品显示线性图案，可切换无衬线首字、内置图案或上传图像。昵称、应用、时间、引用、更多操作同排。上下各留 18px。引用块左侧 2px 主题橙色线，不随头像变化，内边距 6px × 12px。原文、引用与输入内容不得作为 HTML 执行。新消息应避免打断用户回读。
3. **输入区。** 默认 1px 灰边，左上橙色竖线 3px × 30px。取得焦点时整个边框转朱橙。上方显示收件人与引用，中间为多行输入，底部依次为模式、附件、暂停、快捷键和切角发送按钮。Enter 换行，Ctrl 或 Command + Enter 发送，输入法组词期间忽略快捷键。输入 @ 可用上下键选人，回车确认，继续输入保留原字符并收起菜单。仅向 Codex 或 OpenCode 发送时可单轮启用原生产物，详见[实测与权限边界](docs/chat-layout.md)。
4. **发言条件。** 额度不足、群暂停、被点名成员不可用、文字与附件均为空时禁用发送。缺少额度时明确差几次。仅发布模式不点名、不扣次数。切换群或页面保留当前草稿和选择，重置演示会清除修改。
5. **目录与筛选。** 每行包含头像、昵称、应用、尾号、标题、状态与操作。勾选结果在底部汇总，切换过滤条件不清空。已加入的会话只显示详情。确认时复核当前群、人数与分享边界。无匹配时提示更换条件。
6. **审批与任务。** 审批详情突出请求范围而非申请者颜色。允许和拒绝均需确认，成员暂停或失去授权后禁用允许。任务须由不同会话负责与复核，提交时必须有证据。退回返回进行中，复核通过进入已完成。结论单独记录待验证项。
7. **模态框。** 最大宽 440px 或视口 94%，最大高 87dvh。背景遮罩隔离主窗口，Esc 与右上角关闭均可退出。移除、撤销授权与清空数据的确认明确影响范围。多选成员实时生效，建群和审批在确认后提交。
8. **可访问性。** 焦点可见，图标按钮提供可读名称，状态同时使用文字、轮廓和颜色。正式发布前逐页检查键盘顺序、焦点返回、读屏提示、减少动态效果和高对比模式。普通正文对比度目标至少 4.5∶1，重要控件边界至少 3∶1。

### 推荐走查路径

- 从[体验引导](./Agent-Chat-UI.html#start)进入会话目录。选择研究和分析，新建讨论群，追加两个 Codex，确认同源不同会话能并存。换群后返回，核对草稿与成员。
- 在示例群选「全部会话」。初始 5 人、额度 4 次，应提示少 1 次。增加一次后发送，点消息「···」核对五条模拟投递。改成仅发布后再发一条，额度不变。
- 从「审查」的消息创建任务，分别指定排障与审查，开始任务，补充采样结果，提交复核，先退回再通过。通过原文链接核对来源。
- 在设置中停用 Antigravity，尝试点名排障，再打开审批中心检查相关申请。重新启用后分别演示允许一次与拒绝。最后到数据与隐私查看脱敏摘要。

### 视觉来源

简历提供了大字标题、通栏、分段边标和右侧几何刻度的构图。桌面稿采用用户最终选定的朱橙。参考[终末地产品页](https://endfield.gryphline.com/en-us)和 [endfield-ui-skill](https://github.com/hhikr/endfield-ui-skill) 的层级思路。后者采用[非商业许可](https://github.com/hhikr/endfield-ui-skill/blob/main/LICENSE)，原型独立绘制图标与组件，未引入其模板或资产。

## 16　从输入到回传的交互细节

### 一次发送的完整过程

1. 输入区分为「可见范围」「需要回答」「讨论方式」和正文。默认群内公开、明确点名后才请求模型。只想留下记录时另选「仅发布」，不扣发言额度。
2. 输入 @ 打开成员选择器，按昵称、产品、尾号搜索。方向键移动，Enter 选中，Esc 关闭。选择产品组时先展开具体成员。名称相同、来源不同必须能区分。
3. 独立意见按成员去重，圆桌讨论按选中次序各发言一次，两席和多席使用相同规则和名称。旧 debate 请求仍限定两席。每个步骤都占一次发言，预算不足时可缩短流程、减少接收者或显式增加额度。
4. 引用消息会带上作者 ID 和可撤销的引用预览。被引用消息的原始可见范围优先于新消息设置。正文含敏感片段、跨提供商转发或高权限原会话时显示实际投递预览。
5. Enter 换行，Ctrl + Enter 发送。输入法组词期间不发送。提交后立即显示本地待提交状态，重复操作沿用本次请求 ID。服务确认保存后才清空草稿。
6. 每位接收者独立显示「已排队 / 执行中 / 等审批 / 已回答 / 超时 / 待核对」。同一产品两个会话响应乱序也必须对应到各自的问题。流式内容只能预览，正式回复才进入讨论。
7. 用户正在读历史时不自动跳到末尾。以「下方有 3 条新消息」返回最新位置。离开群后保留未发送草稿与滚动锚点。结论可选中部分消息生成，调用模型总结前显示额外消耗。

### 需要特别区分的状态

| 条件 | 用户看到什么 | 可执行操作 |
|---|---|---|
| 只发现应用，没发现原会话 | 「请在指定窗口配对」 | 复制一次性配对码、查看步骤、取消 |
| 同产品会话重名 | 昵称、项目和不同 ID 尾号 | 逐个选中、设置群昵称、定位原窗口 |
| 手动收取与自动响应混合 | 发送前分别列出两种接收者 | 仅发自动成员、同时留收件箱、返回修改 |
| 对方正在原窗口输入 | 「用户正在接管」，提示该成员已暂停 | 等待、取消未提交项、确认继续 |
| 已投递但结果未知 | 显示最后可信回执，隐藏普通重发按钮 | 核对原窗口、补读历史、结束等待 |
| 部分成员未回答 | 汇总实际回答数并列出缺席者 | 展示已有结果、追加已获授权的轮次，不能代替成员表态 |
| 分享文件或发起执行 | 预览真实接收者、版本、工具和范围 | 仅分享摘录、允许一次、拒绝 |

**原型的范围**　当前可操作建群、邀请、点名、引用、发布、审批、任务流转、结论回溯、连接和偏好。发言按每名被点名成员一次计算。讨论模式只演示选择、人数校验和模拟投递，不自动生成回复。审批不会执行工具。演示数据保存在页面内存中，刷新即恢复。安装包、常驻服务、真实插件、系统通知与持久化属于后续开发。

## 17　桌面端技术选型与交付

**建议首版采用 Tauri 2 + React + TypeScript + 独立 Node.js 服务 + SQLite。** 第 07 节的房间服务继续负责调度。选择 Tauri 的主要原因是 Windows 可复用 WebView2，托盘、窗口和受限系统调用可以集中放在 Rust 层。代价是需要维护 Rust 和 Node 两条构建链。服务仍携带 Node，包体与内存收益需实测。若目标企业禁用 WebView2，可用同一前端和服务验证 Electron 版本，比较安装体积、冷启动、空闲内存及更新成本后再决定。

### 进程与通信

| 组件 | 建议实现 | 生命周期与权限 |
|---|---|---|
| 桌面壳 | Tauri 2、Rust、[单实例](https://v2.tauri.app/plugin/single-instance/)、[托盘](https://v2.tauri.app/learn/system-tray/) | 再次启动聚焦已有窗口。关窗可释放 WebView。托盘仍可暂停调度、查看待审批和完全退出 |
| 界面 | React、TypeScript、Vite，本地打包 CSS 与字体 | 共享时间线、成员选择器和审批组件。按房间保存草稿、滚动锚点和点名列表。长记录按消息 ID 虚拟滚动，流式更新不强制抢走阅读位置 |
| 房间服务 | TypeScript 编译为 JS，随包分发固定版本 Node 运行时及依赖 | 按登录用户持有独占锁，单写 SQLite。进程独立于窗口，用户无需另外安装 Node。服务启动及退出都留本地日志 |
| 厂商插件 | MCP stdio、原生扩展或协议适配器 | 入口只传受限命令。每个连接报告版本、能力、原会话身份和健康状态。慢插件有独立超时及熔断，禁止阻塞其他成员 |
| 存储 | SQLite、附件目录、Windows 凭据库 | 数据写入当前用户应用数据目录，工作区只保存用户明确导出的文件。令牌通过引用取用，日志遮盖凭据与私有路径 |

1. 启动时先尝试连接当前用户的服务。若无响应，核对独占锁再启动可信的[随包程序](https://v2.tauri.app/develop/sidecar/)。单实例插件控制窗口，服务另行加锁，防止插件和桌面同时启动两个写入者。宿主退出策略要独立测试，不能假设辅助进程会自动常驻。
2. Windows 正式版由 Rust 代理访问[命名管道](https://nodejs.org/api/net.html)。使用原生安全描述符把管道权限限制到当前登录用户并拒绝远程连接，核验对端和实例密钥。仅用含用户名的管道名不能完成认证。握手交换协议范围、实例 ID、能力和最后确认的事件号。版本无交集时暂停写请求，提示升级。
3. WebView 只可调用已列举的命令，如读取房间、申请投递、暂停和批准单项操作。按窗口设置 [Tauri capabilities](https://v2.tauri.app/security/capabilities/)，不暴露任意命令行或全盘文件访问。聊天 Markdown 禁用原始 HTML，附件按标识读取，外链确认后交给系统浏览器。
4. 开发期浏览器复用第 07 节的 HTTP 和 SSE。两种入口共用命令校验、请求去重和事件序号。桌面重连按序补读，遇到日志已清理则获取快照再接增量。群记录恢复不代表厂商会话已恢复，未知投递先对账。

### 崩溃恢复、发布和验证

- **事务。** 消息、逐成员投递记录、额度预留和待发送事件一起提交。事务成功后再调用厂商。使用本地磁盘的 [SQLite WAL](https://www.sqlite.org/wal.html)，定期检查点并限制长读。升级前在线备份并核验完整性，禁止只拷贝运行中的主库文件。外部已执行但本地未落回执时标记待核实。
- **安装。** Windows x64 优先使用 [NSIS 与 WebView2 安装策略](https://v2.tauri.app/distribute/windows-installer/)，区分在线引导与离线包。按用户安装，首次运行由用户选择是否[登录自启](https://v2.tauri.app/plugin/autostart/)。原生依赖按目标架构和 Node ABI 构建，干净虚拟机验证无全局 Node 环境。
- **更新。** 安装包做 Windows 代码签名，[更新包另行验签](https://v2.tauri.app/plugin/updater/)。停止接收新任务，排空或记录在途请求，备份后迁移数据库，再同时切换壳、服务与内置插件。失败时恢复匹配的程序和快照，保留失败日志，避免旧程序直接打开新结构。卸载时分开提供保留数据和清除数据。
- **桌面专项验收。** 在第 12 节基础上增加双击重复启动、关窗继续讨论、断开重连、同名会话改名、托盘暂停、完全退出、跨用户拒绝连接、版本不兼容、迁移中断和恢复演练。用两个 Codex 加一个 Antigravity 验证重启后收件人仍正确。键盘检查中文输入法选词、焦点回到输入框、缩放和高对比度模式。
- **开发顺序。** 先在 M0 验证已有会话的接入能力。用模拟服务打通 C 版点名、暂停和回执，再替换为真实适配器。最后交付托盘、自启、安装和升级。第 13 节原估时未包含完整桌面工程，需根据接入实测另排工期。
