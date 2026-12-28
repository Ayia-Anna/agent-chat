# 项目文件夹、原生对话邀请与多 Agent 编排

这份文档区分本次已实现的行为、各宿主的能力限制和实测范围。适用于 v0.3.4 和配套 Windows x64 构建。

## 1. 使用流程

1. 在左栏「项目」右侧点「＋」。项目名称可留空，此时使用主目录的文件夹名。创建前切换主目录会更新默认名称，手动填写的名称保持不变。Windows 桌面版点「选择文件夹」，在资源管理器样式的窗口中输入地址或搜索目录。按住 Ctrl 或 Shift 可多选，也可以分次添加。也可以粘贴绝对路径，按 Enter 或点「添加」。浏览器版使用路径输入框。
2. 第一个文件夹是主目录。可以将其他目录「设为主目录」，也可以点路径右边的「×」移除。自建项目至少保留一个文件夹。「默认项目」由系统管理。
3. 在项目行的「… → 编辑文件夹」调整目录并保存。已有对话保留自己的项目、工作目录和历史。修改只影响下一次创建的对话。
4. 在项目下建群，或把群移动到该项目。右栏点「邀请成员 → 新建对话」，展开源文件夹确认工作范围，选择 Agent、模型、推理强度，可选填对话名称，再点「创建并加入本群」。
5. DeepSeek Harness 和 Kimi 的 ACP 接口有两个步骤。点「创建空对话并读取模型」后选择模型，等推理强度刷新，再点「加入本群」。退出表单会保留已创建的原生空对话。
6. 成员出现在右栏后，直接 @ 点名。创建过程不发送开场白、不调用模型推理、不消耗群发言额度。需要邀请原有会话时仍用「已有对话」。

| 创建项目并设置主目录 | 邀请时核对项目和模型 |
| --- | --- |
| ![创建项目并选择两个目录](project-folders.png) | ![演示区的新建对话表单](project-invite.png) |

截图来自浏览器演示区，示例目录和模型用于演示。真实工作区会检查目录和宿主能力。Windows 文件夹选择器由配套桌面壳提供。

## 2. 哪些组合可以使用

| Agent | 默认项目 | 自建项目 | 模型和推理强度 |
| --- | --- | --- | --- |
| Codex | 创建未分配项目的线程，工作目录由工作台提供 | 支持一个或多个根目录。遍历原生项目，精确匹配时复用项目，否则创建项目 | 从 `model/list` 读取可见模型和档位。创建时校验，显式选择同时保存在群成员设置中 |
| OpenCode v2 | 优先使用 scratch。宿主关闭该能力或旧版不支持时使用内部目录 | 一个目录。由宿主解析并创建或复用，核对规范目录和项目 ID | 从 `/api/model` 读取可用模型和 variant，随创建请求写入并检查返回值 |
| DeepSeek Harness | 内部目录 | 一个目录。ACP 用 `cwd` 确定会话所属工作区 | 从空对话的分组配置中读取模型，切换后重新读取当前模型支持的推理强度 |
| Kimi Code | 内部目录 | 一个目录。依赖 ACP v1 可持久化且可恢复的会话 | 读取宿主公布的标准配置。若明确返回当前模型为空，需选择或配置模型 |
| Antigravity | 已连接 ConversationService 时可创建空闲的无项目对话 | 一个或多个本地目录，完整集合相同则复用，否则创建项目后新建对话。需启用桥接插件 | 复用本地模型预设、已观察到的模型及自定义配置。具体可用性由宿主决定 |
| 演示区 | 本地模拟 | 支持多目录模拟，允许虚拟绝对路径 | 本地模拟模型及 low、medium、high，不访问真实连接器 |

**边界条件**

- 默认内部目录为 Windows 的 `%LOCALAPPDATA%\AgentChat\DefaultWorkspace`，缺少该环境变量时使用 `~/.local/share/AgentChat/DefaultWorkspace`。各默认群可能共用这个目录。不要把它当作群之间的文件隔离边界。
- 多根项目使用 Codex 或 Antigravity。单目录连接器遇到多根时会在创建之前停止。OpenCode 若将 Git 子目录归入父仓库，或另一份克隆和所选目录共享项目 ID 且规范目录不同，也会停止。此时选对应项目根目录或使用支持完整集合的连接器。
- Codex 需要支持 `project/list`、`project/create`、`project/read` 和 `runtimeWorkspaceRoots` 的 App Server。新建还需要 `account/read` 返回可核对的用户标识。仅返回登录类型的 API Key 模式无法确认首轮归属，可改用 ChatGPT 登录或邀请已有会话。
- 对话名称最多 48 个字符。未填写时使用产品名和「新对话」。ACP 的名称保存在工作台，原生端可能显示自己的标题。重名成员沿用现有的会话尾号区分规则。
- 旧测试项目未配置目录时不推断仓库，不修改本机旧数据。若要继续使用其中一个，可手动编辑文件夹或重新建项目。删除项目和移除目录均不会删除磁盘上的源文件，也不会删除原生项目和会话。

## 3. 目录匹配与原生项目

### Codex 桌面侧栏

部分 Windows 桌面版本已经迁移原生项目，但仍从旧版索引显示项目和会话。此时 `thread/read` 的 `projectId` 与实际目录正确，桌面侧栏仍可能显示无项目。新建成功或恢复空会话后，[侧栏同步](../packages/server/src/adapters/codex-sidebar.ts) 检查 Codex Home 中 `.codex-global-state.sqlite` 的迁移状态。仅在识别出唯一的旧版迁移记录时，按完整目录集合复用或补充本地项目、显示顺序、原生项目映射和本地会话归属。所有写入在同一事务内完成。

默认项目和已手动指定归属的对话不改动。无法核对目录时不覆盖映射。此兼容逻辑依赖桌面版本的本地索引结构，不修改 Codex 的线程数据库，也不获取额外文件夹权限。已运行的客户端可能继续使用内存中的旧列表，需要完全退出 Codex 后重新打开。

### 3.1 两种比较分别回答两个问题

**应当在哪个原生项目里新建？** 比较目录集合。真实目录先通过 `realpathSync.native` 解析真实路径，再检查目录类型并按首次出现顺序去重。比较集合时统一 Windows 盘符路径的斜线、大小写和末尾分隔符，保留 UNC 的主机与共享名，保留 POSIX 路径大小写。名称只用于缺失时创建新项目。默认项目直接走无项目分支。

**用户确认的启动位置有没有变？** 比较有序列表。`folders[0]` 用作启动目录。即使集合相同，顺序变化也可能切换主目录。提交时将客户端看到的项目名、有序目录与服务端存储核对，创建完成后复查群归属、目录和连接配置。

| Chat 项目根目录 | Agent 已有项目 | 处理结果 |
| --- | --- | --- |
| `[A, B]` | 名称不同，目录为 `[B, A]` | 复用该项目。工作台记录 A 为主目录，Antigravity 保留原生项目目录顺序 |
| `[A, B]` | 同名项目仅含 A，另一项目含 A、B、C | 两者均不匹配。Codex 或 Antigravity 新建含 A、B 的项目 |
| `[A]` | 目录为 A 的父级或子级 | 不复用。宿主无法精确区分时提示原因 |
| `[A, A]` | 目录为 A | 保存时去重为 `[A]` |
| 默认项目 | 有同名原生项目 | 跳过同名查找，使用无项目或内部目录 |

Codex 按宿主列表顺序取第一个完整匹配。新建时传入随机幂等键，检查返回的全部根目录。相同账号、相同目录集合的并发邀请共用进行中的项目查找，每次独立邀请都创建新线程。该协调范围为单个服务进程，不涵盖其他独立客户端同时创建的情况。

### 3.2 Antigravity 本地项目

Antigravity 的[项目说明](https://antigravity.google/docs/projects/)支持单个或多个文件夹。以下调用来自 Windows 桌面端 2.43.1 的本机验证，依赖该版本的本地接口。从 Agent Chat v0.3.1 起支持自建项目，v0.3.0 仅支持默认项目。

1. [项目适配器](../packages/server/src/adapters/antigravity-projects.ts) 通过已连接的本机服务调用 `ListProjects`，仅列出本地项目。按每批 50 个 ID 调用 `ReadProjects`，在宿主列表顺序中选择首个完整匹配。普通文件夹从 `folderUri` 读取，Git 仓库从 `gitFolder.folderUri` 读取。遇到远程资源、已归档项目、工作区占位项或多余目录时不会复用。批量读取缺项则停止。
2. 没有匹配项时生成新项目 ID，用工作台项目名和所有源文件夹调用 `CreateProject`。Git 仓库根目录按 `.git` 文件或文件夹识别。创建请求不指定工具权限。并发邀请共享同一宿主、同一目录集合的查找与创建，各自新建对话。
3. `ReadProject` 回读完整目录后，`CreateConversation` 携带项目 ID，不发送首条消息。对话回执先落库，再按 ID 调用 `GetConversation` 验证根对话、项目和空闲状态。默认项目跳过项目读写，按原来的无项目流程处理。
4. `antigravity_session_projects` 按绑定持久化原生项目 ID 与目录快照。恢复待确认的邀请和每次投递前重新检查项目及对话。发现项目移动、目录变化、环境不符或宿主不可用时停止投递。工作台编辑目录不会改动已存在的原生项目。Antigravity 管理实际工作目录，复用时不重排其目录。

### 3.3 创建与后续投递

```mermaid
sequenceDiagram
    participant U as 群聊邀请面板
    participant S as Agent Chat 服务
    participant DB as SQLite
    participant A as 原生 Agent
    U->>S: 读取新对话选项
    S->>DB: 核对群、项目、连接和私聊限制
    S-->>U: 模型、推理强度、能力说明
    U->>S: 提交请求编号、项目快照和选择
    S->>DB: 预留本次邀请
    alt Codex 或 Antigravity 自建项目
        S->>A: 查找完整目录集合
        opt 无匹配
            S->>A: 创建并核对原生项目
        end
    else OpenCode 单目录
        S->>A: 解析 location 并核对项目
    end
    S->>A: 创建空对话
    opt ACP 先创建后配置
        S->>DB: 保存原生会话 ID
        S-->>U: 返回当前模型与可选配置
        U->>S: 使用相同请求编号切换模型或确认加入
        S->>A: 恢复同一会话并核对配置
    end
    S->>DB: 复查后原子写入绑定、成员、模型与邀请结果
    S-->>U: 刷新群成员
```

Codex 空对话在首条消息前可能不出现在 `thread/list` 中。工作台用 `thread/name/set` 和 `thread/read` 核对新建结果。首次投递若列表缺少此线程，仅允许有工作台创建记录、没有历史轮次、当前账号摘要和原生项目均匹配的线程继续。随后检查排队情况、占用状态和只读恢复结果。恢复时重新传入目录，并核对实际返回的项目、工作目录和所有根目录。已有普通绑定沿用原账号会话列表校验。

原生端仍持有写入权时，Codex 继续使用原队列路径。桌面持有的对话无法覆盖不同模型或强度时会拒绝本轮。工作台改项目、改目录、移群、删群都不会自动迁移已绑定的原生会话。

## 4. 实现位置与数据契约

### 4.1 代码地图

| 职责 | 入口 | 关键行为 |
| --- | --- | --- |
| Windows 桌面桥 | [Desktop.cs](../apps/desktop/Desktop.cs) | 只接受工作台来源，退出 WebView 消息回调后启动[系统文件夹选择器](../apps/desktop/ProjectFolderPicker.cs)，取消不改变列表 |
| 项目导航 | [Projects.tsx](../apps/web/src/components/Projects.tsx)、[ProjectFolders.tsx](../apps/web/src/components/ProjectFolders.tsx) | 创建与编辑共用对话框，管理目录顺序、重复路径与保存失败 |
| 邀请交互 | [Rails.tsx](../apps/web/src/components/Rails.tsx)、[NewSessionForm.tsx](../apps/web/src/components/NewSessionForm.tsx) | 切换 Agent 清空旧选择，取消过期的加载请求，配置 ACP 时固定对话身份 |
| 项目数据 | [db.ts](../packages/server/src/db.ts)、[rooms.ts](../packages/server/src/store/rooms.ts)、[project-folders.ts](../packages/server/src/project-folders.ts) | 保存路径，区分默认与自建项目，按真实或演示工作区校验 |
| 服务端编排 | [workspace.ts](../packages/server/src/routes/workspace.ts)、[session-invites.ts](../packages/server/src/session-invites.ts) | 预检、去重、请求状态、外部创建与本地提交 |
| 原生协议 | [codex-projects.ts](../packages/server/src/adapters/codex-projects.ts)、[opencode.ts](../packages/server/src/adapters/opencode.ts)、[acp-session.ts](../packages/server/src/adapters/acp-session.ts)、[antigravity.ts](../packages/server/src/adapters/antigravity.ts) | 将目录、项目、会话、模型、推理强度映射到宿主支持的协议 |
| 加入与投递 | [members.ts](../packages/server/src/store/members.ts)、[scheduler.ts](../packages/server/src/scheduler.ts)、[codex-rpc.ts](../packages/server/src/adapters/codex-rpc.ts) | 入群可见范围、隔离、发言授权、会话租约和结果核对 |

### 4.2 接口

所有操作使用现有工作台鉴权。房间决定工作区。创建原生对话时不接受客户端指定的原生项目 ID 或原生会话 ID。

| 请求 | 约定 |
| --- | --- |
| `POST /v1/projects` | `mode` 和至少一个 `folders`，`name` 留空使用主目录名，返回规范化后的列表、稳定的 `projectId` 和 `revision`。同名返回 409 |
| `PATCH /v1/projects` | 携带 `mode`、`name`、`projectId`、`revision` 和完整新 `folders`。重命名、置顶和 DELETE 同样检查版本，冲突返回 409 |
| `GET /v1/rooms?mode=live` | `projectFolders` 按项目名索引，默认项目为 `[]`。`projectVersions` 给出对应的项目 ID 和修订号 |
| `POST /v1/rooms` | 指定已存在的 `projectName`。省略或空白时使用默认项目，未知项目名会被拒绝 |
| `GET /v1/rooms/{id}/new-session?product=codex` | 返回 `options`、`detail` 和 `capabilities`。`prepare: true` 表示需先显式创建 ACP 空会话 |
| `POST /v1/rooms/{id}/new-session` | 普通创建或最终确认返回 `member`。ACP 准备阶段返回 `prepare`、`options`、`model` 和 `detail` |

一次普通邀请的请求体如下。`model` 和 `effort` 可省略，显式指定时使用上一步返回的实际 ID。

```json
{
  "product": "codex",
  "title": "性能审查",
  "projectName": "星港客户端",
  "projectId": "6edbb9dbd772425ea8c2a2c017062658",
  "revision": 1,
  "folders": ["E:\\Projects\\Starport\\client", "E:\\Projects\\Starport\\shaders"],
  "requestId": "616e8315-9a6c-4e92-9ce8-7f9801521906"
}
```

ACP 第一次提交带 `prepare: true`，省略模型和强度。切换模型时继续带 `prepare: true` 和同一个 `requestId`，传入目标 `model`。最终确认去掉 `prepare`，带回所选 `model` 和可选 `effort`。DSH 的模型 ID 可能是序列化的提供方与模型组合，显示名只用于界面。

### 4.3 持久化与故障

- `projects.folders_json` 保存有序路径。`project_id` 唯一且与名称无关，群索引仍按工作区和项目名关联。重命名和保存目录都会递增 `revision`。项目删除沿用原有群移动及删除确认流程。
- `session_invites` 保存请求编号、群、指纹、状态、原生会话 ID、成员 ID 和最终选择。状态为 `creating`、`prepared`、`created`、`joined`、`abandoned` 或 `unconfirmed`。相同请求成功重试返回原成员。编号冲突、已经退群、并发中的重复请求均不会重新建会话。
- `codex_session_projects` 按绑定保存原生项目 ID、创建时根目录和账号摘要。摘要用于核对，库内不保存登录凭据。`bindings.origin` 为 `new_session`，成员模型沿用 `session_models` 与 `member_models`。
- 外部进程和 HTTP 调用不占用 SQLite 写事务。绑定、成员、模型和成功回执在同一事务中写入，提交后才通知前端。新增成员不会自动得到入群前的历史、管理员身份或隔离工作树的写入预授权。项目文件和工具权限见[成员权限说明](chat-layout.md#生成文件和图片)。
- **外部已经创建，本地尚未确认** 时，服务无法跨宿主回滚。原生端可能留下空项目或空对话。请先核对原生端和成员库，不要通过改名连续重试。已知 ACP 会话 ID 时可在原表单继续配置。进程中断或表单关闭后，打开本群「讨论与恢复 → 未完成邀请」即可核对。
- **项目已变动** 时重新打开邀请并核对目录。**原生端无准备能力** 时可以邀请已有会话。**模型失效** 时重新加载可用选项。宿主已经接受的对话不自动删除或重发。

## 5. 多 Agent 工作台的架构与改进

### 5.1 当前职责

Agent Chat 负责跨产品的项目选择、会话身份、群内路由、权限和任务进度。各 Agent 负责自己的模型、工具、原生历史和运行环境。一次邀请创建一个独立会话，同一个产品可在一个群里承担多个角色。

| 层次 | 当前机制 | 需要守住的约束 |
| --- | --- | --- |
| 工作台 | React + WebView2，Fetch API 与 SSE，工作区和房间索引分离 | 切换项目、群或账号时丢弃失效的异步响应 |
| 房间与协作 | SQLite WAL、RoomStore、RoomRouter、讨论轮次和发言额度 | 先核对成员、可见性和授权，加入与发言独立 |
| 执行调度 | RoomScheduler、按群并发限制、原生会话租约、按投递 ID 对账 | 同一会话不能被不同群并发写入，未知结果不能自动重发 |
| Agent 连接 | Codex App Server、OpenCode v2、ACP stdio、Antigravity 服务与 Sidecar、Mock | 只使用确认过的能力，无法核对项目时明确停止 |
| 任务、审批和交付 | MCP、任务树、工作树、审批、原生产物、群归档 | 选择源文件夹本身不授予写权限。原生权限和群内权限分别核对 |

### 5.2 参考仓库与采用方式

| 本地参考实现 | 采用的设计判断 |
| --- | --- |
| `deepseek-harness-dsh-v0.4.0-rc.1/packages/acp/acp/src/index.ts` | `session/new` 与 `session/resume` 分开，恢复核对 cwd，使用宿主公布的关闭能力。该版明确拒绝附加目录 |
| 同目录 `model-control.ts`、`session.ts` 和 `README.zh.md` | 保留不透明模型值和分组标签，切换模型后使用新的配置快照，顺序应用模型和强度 |
| `opencode-2.6.7/packages/core/src/project.ts`、`session.ts` | 从 location 解析项目，按规范目录校验。项目 ID 和会话 ID 分开保存与核对，同仓库多克隆需要额外检查 |
| `opencode-2.6.7/packages/protocol/src/groups/location.ts`、`project.ts`、`session.ts` | 按公开协议传目录、模型、variant 与会话 ID，区分 scratch 和显式目录 |
| 本机 Codex App Server 生成的 `ProjectCreateParams`、`ThreadStartParams` 和 `ThreadResumeResponse` | 以宿主实际支持的请求和回执设计多根匹配，启动与恢复分别核对 |

### 5.3 七项改进的使用与验收

#### 1. 找回中断的邀请

右侧「讨论与恢复」展开后显示未完成邀请，列出 Agent、时间、项目版本、处理阶段和截短的会话尾号。正在执行的请求不可同时恢复或放弃。退出邀请表单不会删除原生会话。

- `GET /v1/rooms/{id}/invites` 查询未完成记录。`POST` 提交 `{id,action}`，操作为 `resume` 或 `abandon`。只能使用服务器保存的原生 ID。放弃保留已占用的请求编号，不删除原生项目或对话。
- Codex 在拿到线程后、设置名称前记录回执。恢复会核对账号摘要、项目、主目录、空轮次和队列。OpenCode 在发出创建请求前保存客户端生成的编号，恢复时 GET 核对目录、项目、模型、历史和收件箱。
- ACP 先从 `session/list` 核对 ID 和目录，再恢复已有会话读取配置。恢复不调用 `session/new`、不设置模型、不发消息。若宿主未列出该会话或目录，自动绑定会停止。Antigravity 按原生会话编号核对空闲状态及项目快照。部分宿主无法提供完整历史或账号证明。
- 丢失回执且缺少编号时只能在宿主检查或放弃。项目、账号或连接无法核对时不会继续绑定。手动开启另一笔邀请会使用新编号，因此应先处理未完成记录。删除整个群会级联删除本地邀请记录。
- [恢复测试](../tests/session-invites.test.ts) 在回执写入后中断，再关闭并重开磁盘数据库。并发恢复只加入一次，核对失败和放弃都不会生成新会话。

#### 2. 防止跨窗口覆盖

编辑器保存打开时的版本。即使将目录改回原值，或者删除后又建立同名项目，旧窗口也会收到冲突。关闭旧窗口，刷新项目并重新确认即可。新对话的请求指纹包含群、项目 ID、版本、目录顺序、Agent 及连接配置，绑定提交前再读取一次。已有绑定不会随工作台项目调整而移动。

#### 3. 固定版本验收

[验收入口](../tests/connector-acceptance.mjs) 核对 Codex CLI `0.180.0-alpha.5.1` 和 OpenCode `2.5.1`。版本缺失或不符会报错，不会套用旧版本结论。协议测试覆盖账号变化、登录过期、模型撤销、项目变化和重启。Chrome 用 WebView 消息验证多选、取消、去重与旧版单路径回执。验收报告分别列出空会话、首次真实回复和多轮恢复。第 6 节记录本次环境。

#### 4. 连接器扩展

[SessionCreator](../packages/server/src/adapters/creation.ts) 将模型读取、直接创建、分步配置和按编号核对统一在一个接口。`maxRoots` 为 null 表示可多目录，0 表示仅默认项目。`projectStrategy` 区分全量根目录、单目录、无项目和演示。`modelTiming` 区分创建前或创建后选模型，`recovery` 指明按 ID、列表或本地回执核对。工作台随接口显示限制。新增连接器时需要注册产品、实现相应创建与验证方法、补充合约测试。编排层统一管理防重、版本检查和入群事务。

#### 5. 用角色模板组建讨论群

在「邀请成员 → 新建对话」填写对话名称与角色说明，选择模型和推理强度，点「保存为角色模板」。可分别保存“审查”“实现”“验证”。在新建普通讨论群时勾选三个模板。服务按勾选顺序逐席创建，最终逐项列出成功或失败。一个模型已下架时，其余席位仍会继续。保存模板本身不发起推理。ACP 需先准备空会话才能选具体模型。

[模板服务](../packages/server/src/role-templates.ts) 通过 `GET/POST/DELETE /v1/roles?mode=demo|live` 分区保存和删除。建群请求带 `roles` 编号列表和 `version` 对象。只记录名称、产品、模型、强度及角色说明，不复制绑定、凭据、发言历史、管理员身份或权限。角色说明可随投递发送给该成员，请勿填写机密信息。私聊、隔离群不提供批量模板选项。

#### 6. 管理员派单和文件写入

1. 在「讨论与恢复 → 管理员派单额度」为每种目标产品设置累计上限，0 表示暂停，留空表示只受总额度限制。`GET/PATCH /v1/rooms/{id}/dispatch` 返回已用次数和上限。一次派给三席记三次，按发送目标的产品分别计数。计数表示已预留的派单次数，独立于模型计费，失败后不自动退回派单额度。房主直接点名不受这个子额度限制。
2. 从消息操作里创建任务，勾选同群前置任务。只有已存在的任务可以作为前置，提交后依赖不可改，防止产生循环。勾选「关联负责人派单」后，该成员同一时间只关联一项未完成任务。前置全部完成后才可开始，执行期间允许接单，复核中暂停，完成后解除关联。任务详情列出已投递派单的会话尾号、投递编号和状态。
3. 在真实工作区开始任务，打开「隔离工作树」，填写可信 Git 根目录与相对文件清单。自建项目只允许已选源文件夹。每个任务用独立的 detached worktree。管理员不能直接给高权限会话派单。工作台控制的写入通过文件清单、成员状态、审批及文件基线检查。拒绝审批、撤销预授权或停用成员后无法沿用失效授权。此机制不约束用户另外在原生工具里执行的操作。
4. 运行本地测试只接受手动确认的 Node 测试文件，在本机当前用户权限下执行。工作树任务完成前必须有相同补丁版本的成功测试结果、独立复核人与复核意见。原仓库 HEAD 改变或目标文件有未提交改动时拦截完成。已完成任务可再次点「合并前检查」。该操作不会修改原仓库或代替用户执行合并。

实现与回归用例见 [派单策略](../packages/server/src/dispatch.ts)、[工作树](../packages/server/src/task-tree.ts)、[派单测试](../tests/native-manager.test.ts) 和 [并行工作树测试](../tests/workbench.test.ts)。

#### 7. 诊断与加载

「设置 → 数据与隐私 → 导出运行诊断」读取 `GET /v1/diagnostics`。最近 500 条数据只在当前进程内保存，包含两个工作区。允许字段为时间、Agent 产品、阶段、毫秒数、结果和固定错误分类。不记录正文、目录、账号、令牌、异常原文或完整会话编号。阶段覆盖会话发现、模型读取、创建、配置、恢复核对、入群和投递提交。`pending` 表示尚待后续处理，`unknown` 表示无法确定，均不能视为已回复。

成员库、审批、任务、设置和 Markdown 渲染器按需加载。导航按钮在悬停或键盘聚焦时预取对应页面。含有消息的群会追加加载 Markdown，入口包缩小不代表每个群的总下载量按相同比例减少。

[启动基准](../tests/startup.py) 使用相同的本机内存服务与 Chrome，每次打开新的浏览器上下文。各版本运行八次，舍弃首轮后取七次中位数。时间从开始导航算起，包括 Playwright 查找、点击与等待，数值随主机负载变化。

| 指标 | 改动前 | 本次预览 |
| --- | ---: | ---: |
| JS 入口 | 533.47 kB | 335.22 kB |
| JS 入口 gzip | 169.53 kB | 109.23 kB |
| 无历史的聊天页面可见 | 108 ms | 97 ms |
| 冷启动后立即点击设置，工作区模式可见 | 187 ms | 217 ms |

入口体积减少约 37%，空白聊天页面提前约 11 ms 可见。首次打开设置需要另取分包，本次测量多用约 30 ms。这里没有测量已有大量消息的真实工作区，也没有据此推断模型响应速度。

## 6. 验证与复现

### 6.1 真实账号和模型

本次在 Windows 上为每个 Agent 单独建一个临时测试群，使用真实账号和原生会话。每个群的房主先点名新成员，要求它只回复一个随机码。收到回复后，测试关闭工作台数据库及监听服务，启动全新 Node 进程，重新打开数据库并执行启动恢复。第二轮只要求回忆上次的码并追加 `-OK`。脚本关闭群聊历史，检查第二次发送的正文不含原码，并检查原生会话标识没有变化。

首轮五个通过的组合共得到 10 条已发布的回复。[脱敏验收记录](live-session-acceptance.json) 从各群的独立测试数据库核对生成，其中 `turnToReplyMs` 是每轮从创建投递到发布的毫秒数，包含等待时间，仅代表本次运行。逐条核对了投递编号、正文和数量，每次点名只发布一条。此次重启覆盖 Agent Chat 服务进程，ACP 会为每次请求启动独立子进程。OpenCode 服务和 Antigravity 桌面端保持在线。没有重启 Windows，也没有在推理中途强制终止服务。

| 原生客户端 | 测试项目和模型 | 创建并入群 | 首轮 | 重启后回忆 |
| --- | --- | --- | --- | --- |
| Codex CLI 0.180.0-alpha.5.1 | 两个根目录，ChatGPT 登录，`gpt-6.3-astra`，`high` | 通过 | 通过 | 通过 |
| OpenCode 2.5.1 | 单目录，已配对本机服务，`volcengine-agent-plan/ark-code-latest` | 通过 | 通过 | 通过 |
| DeepSeek Harness 0.4.0-rc.1 | 单目录，ACP，方舟 `ark-code-latest` | 通过 | 通过 | 通过 |
| Kimi Code 2.11.1 | 单目录，ACP，方舟 `ark-code-latest` | 通过 | 通过 | 通过 |
| Antigravity 2.43.1 | 默认项目，指定 `flash`，Sidecar 通知和 MCP 回传 | 通过 | 通过 | 通过 |
| Kimi Code 2.11.1 官方服务 | 单目录，Kimi Code 登录，账号默认模型 | 通过 | HTTP 403，验证模型访问被拒时的提示 | 首轮被拒，未执行 |

**Antigravity 项目功能复测**

默认、单目录、双目录各在独立群内完成一次新建和两轮真实回复。双目录用例把一个随机码拆成两段，分别保存在两个临时目录的 `project-proof.txt` 中，首轮请求不包含随机码。成员读取两份文件并按顺序拼接正确，服务进程重启后再次正确回忆。另用带中文、空格、`#` 的普通目录与 Git 仓库，反转顺序、更换工作台项目名称后仍复用同一原生项目，产生独立对话，原生项目数量未增加。新增数据在验收 JSON 的 `antigravityProjects` 中。

首个双目录用例已经发布两轮回复，但退出时仍有宿主连接，脚本判定超时。后续复测正常退出。服务关闭时先等待活跃响应结束，再清理空闲连接。

**测试环境与账号范围**

- 模型栏记录测试时的选择或默认值。Antigravity 发送时指定 `flash`，宿主回传的会话信息为 `gemini-4-hydrogen-tiered`、`high`。记录同时保留请求值和回读值，不能根据别名确认底层模型路由。

- DSH 和 Kimi Code 可执行文件安装在临时目录。两者的方舟测试使用临时配置，通过只监听本机的转发服务调用同一方舟模型。DSH 的测试没有使用 DeepSeek 官方推理服务。Kimi 官方服务的权限错误与自定义模型的成功结果分别记录。
- Kimi 自定义模型需要在模型配置中声明协议。本次方舟配置使用 `protocol = "openai"`。自定义目录和 ACP 登录可参阅 [Kimi Code 数据目录](https://github.com/MoonshotAI/kimi-code/blob/main/docs/en/configuration/data-locations.md)和 [Kimi ACP](https://github.com/MoonshotAI/kimi-code/blob/main/docs/en/reference/kimi-acp.md)。
- 新的原生项目、会话及临时工作区保留用于核对。排查时创建的空会话、拒绝和只完成一轮的会话也可能出现在宿主列表。验收没有改动原有群聊。

**本次修复**

1. Antigravity 会将无项目对话标记为 `outside-of-project`。默认项目识别这个标记。自建项目要求项目编号一致，子会话不能用于新建邀请。Windows 桌面服务按安装路径、进程号和环回监听端口核实唯一的宿主。没有匹配项时仍可通过原有配对方式连接。
2. 只排队通知有时无法唤醒 Antigravity。新建邀请和角色模板建群会请求房主确认。新建时未选模型默认用 `flash`。房主或其他成员点名时，Sidecar 按接收方的群内模型和思考深度以用户身份发送固定通知，正文由插件领取。改回跟随原会话后不指定模型。宿主可能在 `room_reply` 后仍显示忙碌，下一轮最多等约 12 秒并复查取消状态，期间不重复发送通知。
3. Windows 上的 DSH 通过 npm 安装时，连接器定位官方 `@deepseek-ai/dsh/lib/bin.js` 再交给 Node 执行。桌面打包将运行时更新到 24.24.0。用打包所用的 Node 和 npm 的 `dsh.cmd` 入口复测，成功恢复同一测试会话和模型。ACP 若报告模型为空，加入群聊和恢复邀请时会要求先配置模型。登录、订阅和模型配置拒绝给出固定提示，不回显服务端错误正文。已有部分输出或工具活动的失败继续按不确定状态处理。
4. [真机测试脚本](../tests/session-live.mjs) 只有收到 `--live` 才会运行，要求精确版本并保留隔离测试目录。测试会调用真实推理服务，可能消耗额度。

### 6.2 隔离测试与复现

本次通过 151 项 Node 测试、两套 TypeScript 检查、Vite 构建、Chrome 端到端和 Windows 隔离安装维护测试。[隔离验收记录](connector-acceptance.json) 对应不调用模型的脚本。其中的 `not run` 仅描述该脚本，真实模型结果见上表。

| 验证范围 | 本次证据 | 尚未覆盖 |
| --- | --- | --- |
| 项目和邀请 | [服务测试](../tests/session-invites.test.ts)、[Chrome 端到端](../tests/headless.py) | 系统原生文件夹弹窗的实际鼠标操作 |
| Codex | [协议测试](../tests/codex-projects.test.ts)、[本机隔离测试](../tests/codex-projects-isolated.mjs)。真实 App Server 验证同目录不同顺序复用、无项目、新建后重启恢复、零轮次 | 隔离脚本模拟账号身份，个人账号另做真机验证 |
| OpenCode | [HTTP 协议测试](../tests/opencode-create.test.ts)、[隔离服务](../tests/opencode-isolated.py)。本机 2.5.1 验证同目录复用、默认目录和空历史 | 2.6.7 scratch 仅做协议模拟 |
| DSH 和 Kimi | [ACP 进程测试](../tests/acp-create.test.ts)、服务端两步邀请测试 | DeepSeek 官方推理服务、Kimi 官方服务成功推理 |
| Antigravity | [项目测试](../tests/antigravity-projects.test.ts) 覆盖精确匹配、并发复用、拒绝不完整列表、恢复与目录变更 | 远程资源、独立工作树与其他宿主版本 |
| Windows | 配套桌面壳和服务打包，隔离安装、维护、回滚、卸载、隐藏窗口与托盘测试 | Windows Authenticode 代码签名 |

在仓库根目录运行。前两项只依赖工作区里的 Node 和 TypeScript。Chrome 测试另需 Python、Playwright 与 Chrome。原生隔离脚本依赖本机安装的对应产品。

```powershell
node node_modules/typescript/bin/tsc -p tsconfig.base.json --noEmit
node node_modules/typescript/bin/tsc -p apps/web --noEmit
node --import ./tests/isolated-env.mjs --test tests/*.test.ts
python -X utf8 tests/headless.py
node tests/connector-acceptance.mjs
python -X utf8 tests/startup.py
```

如需对比两个前端构建，可在 `tests/startup.py` 后追加两个 dist 目录的绝对路径。旧版基准是实施本节七项改进前的构建。

真机验收使用 `node tests/session-live.mjs --live <产品ID> <程序绝对路径> "<完整版本输出>" <目录个数>`。产品可选 `codex`、`opencode`、`deepseek-harness`、`kimi-code`、`antigravity`。0 表示默认项目，1 表示单目录，2 用于 Codex 或 Antigravity。可用 `AC_TEST_MODEL` 与 `AC_TEST_EFFORT` 指定能力列表中的实际值。先在各自宿主完成账号和提供商配置。

- OpenCode 使用 `AC_TEST_LOCAL_PAIR=1` 读取本机已有配对。也可用 `AC_TEST_ENDPOINT` 指定独立的 127.0.0.1 HTTP 源，在进程环境中提供 `AC_TEST_AUTH` 认证头。请勿把凭据写进脚本、命令历史或报告。
- DSH 可传 npm 包中 `lib/bin.js` 的绝对路径。Kimi 传 `kimi.exe`。
- Antigravity 传 `language_server.exe` 的绝对路径、运行中宿主的版本和目录个数。需要已启用的 Sidecar、Hook、MCP、已有本地服务配置和空闲的 43120 端口。运行此项会以用户身份向新建测试对话发送两轮桥接通知。将最后的目录个数设为 1 或 2 可测试自建项目。双目录另设 `AC_TEST_PROJECT_FILES=1` 可验证实际读取两个目录的临时文件。

Windows 桌面打包使用 `pwsh -NoProfile -File apps/desktop/build.ps1`，打包后运行 `python -X utf8 tests/desktop-smoke.py`。构建会写入 `dist/windows`。更新包由维护工具验签。安装器未做 Windows Authenticode 代码签名。
