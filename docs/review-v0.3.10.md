# v0.3.10 评审处理记录

## 1. Antigravity 的历史轮次

确认存在漏查。后来的手动输入或补充通知会改变轨迹末轮。现在按每轮起始步骤向前定位，核对会话、轨迹、领取时间和完整通知，只检查目标轮到下一轮之前的步骤。回传答案仍核对执行 ID 和步骤。读不到稳定页面时保留现有卡片，后续轮询再确认。

保留空闲状态和目标轮结束两重检查。输入框空闲时，下载或计时器可能仍在后台运行。若宿主已删除轨迹或一直无法返回有效数据，仍需人工核对。回归见 [问题卡片](../tests/antigravity-questions.test.ts) 和 [结束等待](../tests/closed-turns.test.ts)。

## 2. Codex 的项目写入和分支

桌面持有线程、需要项目写入且模型或权限不匹配时，才走可写分支。原来的判断过窄，但桌面持有本身不会必然触发分支。现在按数字版本只读打开最新的 state_N.sqlite，支持 managed/restricted 与 workspaceWrite 的常见拼写。后者核对工作目录和额外可写目录。新库不可读时不从旧库推断当前授权。dangerFullAccess 能写入项目外，仍不按项目限定写入复用。

数据库 v9 增加 pending_codex_forks。收到新线程 ID 后立即登记，接管成功时与绑定变更一起清除，失败时在对应消息的状态提示里保留 ID。未自动归档，避免处理用户已打开或已开始工作的线程。若宿主建好线程却未返回 ID，本地无法记录该线程。见 [分支与权限](../tests/codex-prepare.test.ts) 和 [续轮](../tests/codex-continuation.test.ts)。

## 3. DeepSeek Harness 的兼容范围

版本清单与实际加载共用 [同一检查](../packages/server/src/adapters/acp-questions.ts)，核对官方 Node 入口、包版本、提问工具与桥接文件。当前仅验证 0.4.0-rc.1。未知版本保留标准 ACP 收发并显示提问降级原因。私有 Cordis 事件可能变化，不能凭版本号相近就启用。见 [适配测试](../tests/acp-questions.test.ts)。

## 4. 连接器检测

设置页对五端分别显示基础收发、项目创建方式和原生提问适配条件。版本对照来自[历史收发验收](./project-session-orchestration.md)，不代表当前账号或所有提问协议均已验证。探测不新建对话、不发真实消息。无法通过被动探测确认的能力显示待实测，Antigravity 优先显示已连接会话服务提供的版本号。

## 5. 模块拆分

Codex 原入口保留导出。codex-client.ts 负责传输与历史，codex-branch.ts 负责预检、恢复和分支，codex-turn-loop.ts 负责发起轮次、补充、提问和续轮。OpenCode 的回复归属判定独立到 opencode-answer.ts。此次按职责拆分，未改动协议消息格式。

## 6. 多群协作

侧栏按当前可回答的交互卡片计数，项目折叠时汇总到项目名旁。计数沿用交互列表的可见性、暂停状态和进程存活检查。排队标签在悬停或展开时显示前序消息编号和成员，跨群时显示来源群。调度和提示共用队首计算，涉及当前页阻塞来源的后台事件会触发增量刷新。尚未生成投递的轮流发言席位仍显示等待发言。见 [排队测试](../tests/workbench.test.ts)、[事件刷新](../tests/event-refresh.test.ts) 和 [浏览器交互](../tests/interaction_ui.py)。

## 2026-12-29 Windows 真机复核

使用独立 SQLite 数据库、临时目录和新建原生会话。账号使用本机配置。Kimi 和 DeepSeek 运行各自的真实客户端，通过方舟 ark-code-latest 完成推理。OpenCode 使用同一模型的已配对桌面服务。测试没有读写原群记录。

| 客户端 | 实际覆盖 |
| --- | --- |
| Codex CLI 0.180.0-alpha.5.1 | 直接提问、桌面持有时的异步回答与续轮、仅测试用的 MCP 授权和表单、同群顺序、同项目跨群阻塞来源、结束等待。第二个 app-server 持有新线程，分别以可写和只读模式验证。可写时原线程直接生成文件，只读时验证分支 ID 先登记、拒绝接管不发送、成功接管后在原项目写文件，核验文件内容。 |
| Antigravity 2.43.1 | 原生单选、提问时立即补充、父卡片保留、两条回复入群、结束等待后下一席继续。同一会话产生后续轮次后，用测试库副本恢复旧占用，确认原生最后一轮已变更，轮询仍能释放旧占用。 |
| OpenCode 2.5.1 | 原生多选、补充合并、结束等待后等宿主空闲、同一会话跨群排队及来源显示。首次模型校验失败，核对本地服务模型列表后同一模型重复验证通过，未复现首次失败。 |
| DeepSeek Harness 0.4.0-rc.1 | 原生多选、结束等待和跨群排队。另在临时副本中将包清单标为未验证版本，确认插件降级后标准 ACP 仍能收发和接收补充。未验证其他真实发行版。 |
| Kimi Code 2.11.1 | 两个群同时提问。Chrome 中核验各群角标、折叠项目合计、倒序选择 BLUE 和 RED、角标清零及回复归属。另测结束等待和跨群排队。 |

真机发现并修复两项兼容问题。

- Codex 标准 workspace-write 策略包含 tmpdir 和 slash_tmp 两个特殊临时位置。比较项目根目录时忽略这两个枚举，仍拒绝额外的具体可写目录和无限制权限。
- Antigravity 拒绝裸 gemini-4-neon 模型名。创建、修改成员设置及发送通知统一补全支持的强度。未选择时优先 medium，仅支持高强度的型号使用其首个合法选项。已验证默认 flash 别名和 Neon 的 medium、high。

复核脚本见 [Codex 原会话恢复](../tests/live-codex-recovery.mjs)、[Antigravity 原生问题](../tests/live-ag-question.mjs)、[跨群问题](../tests/live-concurrent-questions.mjs)、[多端原生问题](../tests/live-native-questions.mjs)、[结束等待](../tests/live-close-wait.mjs) 和 [项目排队](../tests/live-serial.mjs)。这些脚本需要显式启用真实测试，会创建会话并消耗模型额度。
