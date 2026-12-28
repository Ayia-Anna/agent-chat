import type { CapabilityDeclaration } from '@agent-chat/shared';
import type { RoomStore } from './store.ts';

const MOCK_CAP: CapabilityDeclaration = {
  discover: 'list',
  deliver: 'mock',
  wake: 'verified',
  reply: 'mock',
  stream: false,
  cancel: 'protocol',
  idempotentSend: true,
  toolIsolation: 'room_sandbox',
};

/**
 * Seeds the isolated Demo Workspace ("星港计划") matching Section 15 & UI-*.png.
 * Strictly tagged `mode='demo'` and `isDemo=true` — never triggers real vendor calls.
 */
export function seedDemoWorkspace(store: RoomStore): void {
  const existingRooms = store.listRooms('demo');
  // Deleting the last demo group must not restore all examples on restart.
  // An explicit demo reset also clears the seeded bindings.
  if (existingRooms.length > 0 || store.getBinding('bind_demo_arch')) return;

  const projectPath = 'E:\\Projects\\Starport';

  const bArch = store.upsertBinding({
    id: 'bind_demo_arch',
    product: 'codex',
    surface: 'codex-desktop',
    nativeSessionId: 'demo-codex-84a1',
    projectPath,
    nativeTitle: '渲染管线拆分',
    displayName: '架构',
    origin: 'original',
    onlineState: 'auto_reply',
    capabilities: MOCK_CAP,
    isDemo: true,
  });

  const bReview = store.upsertBinding({
    id: 'bind_demo_review',
    product: 'codex',
    surface: 'codex-desktop',
    nativeSessionId: 'demo-codex-53b8',
    projectPath,
    nativeTitle: '资源缓存复核',
    displayName: '审查',
    origin: 'original',
    onlineState: 'auto_reply',
    capabilities: MOCK_CAP,
    isDemo: true,
  });

  const bDebug = store.upsertBinding({
    id: 'bind_demo_debug',
    product: 'antigravity',
    surface: 'antigravity-app',
    nativeSessionId: 'demo-ag-7c20',
    projectPath,
    nativeTitle: '首帧波动定位',
    displayName: '排障',
    origin: 'original',
    onlineState: 'auto_reply',
    capabilities: MOCK_CAP,
    isDemo: true,
  });

  const bFront = store.upsertBinding({
    id: 'bind_demo_front',
    product: 'antigravity',
    surface: 'antigravity-app',
    nativeSessionId: 'demo-ag-129d',
    projectPath,
    nativeTitle: '编辑器交互',
    displayName: '前端',
    origin: 'original',
    onlineState: 'auto_reply',
    capabilities: MOCK_CAP,
    isDemo: true,
  });

  const bReg = store.upsertBinding({
    id: 'bind_demo_reg',
    product: 'opencode',
    surface: 'opencode-desktop',
    nativeSessionId: 'demo-oc-de19',
    projectPath,
    nativeTitle: '回归测试计划',
    displayName: '回归',
    origin: 'original',
    onlineState: 'auto_reply',
    capabilities: MOCK_CAP,
    isDemo: true,
  });

  // Two additional uninvited sessions (DSH & Kimi Code) visible in Sessions catalog
  store.upsertBinding({
    id: 'bind_demo_dsh',
    product: 'deepseek-harness',
    surface: 'dsh-acp',
    nativeSessionId: 'demo-dsh-81b4',
    projectPath,
    nativeTitle: '编译耗时研究',
    displayName: '研究',
    origin: 'original',
    onlineState: 'auto_reply',
    capabilities: MOCK_CAP,
    isDemo: true,
  });

  store.upsertBinding({
    id: 'bind_demo_kimi',
    product: 'kimi-code',
    surface: 'kimi-acp',
    nativeSessionId: 'demo-kimi-297d',
    projectPath,
    nativeTitle: '采样结果分析',
    displayName: '分析',
    origin: 'original',
    onlineState: 'auto_reply',
    capabilities: MOCK_CAP,
    isDemo: true,
  });

  // Room 1: 渲染管线优化
  store.createProject('demo', '星港计划', [projectPath]);
  const room1 = store.createRoom({
    id: 'room_demo_render',
    projectName: '星港计划',
    name: '渲染管线优化',
    description: '排查场景切换首帧时间从 16 ms 跳到 42 ms 的原因',
    mode: 'demo',
    budgetTotal: 4,
  });

  const joined = store.addMembersBatch(room1.id, [
    { bindingId: bArch.id, displayName: '架构', avatarColor: '#FFBF48', roleNote: '渲染管线拆分' },
    { bindingId: bReview.id, displayName: '审查', avatarColor: '#E2DDC7', roleNote: '资源缓存复核' },
    { bindingId: bDebug.id, displayName: '排障', avatarColor: '#7FDECF', roleNote: '首帧波动定位' },
    { bindingId: bFront.id, displayName: '前端', avatarColor: '#95BFEA', roleNote: '编辑器交互' },
    { bindingId: bReg.id, displayName: '回归', avatarColor: '#CCA8ED', roleNote: '回归测试计划' },
  ]);

  const mArch = joined[0].member!;
  const mReview = joined[1].member!;
  const mDebug = joined[2].member!;
  const mFront = joined[3].member!;
  const mReg = joined[4].member!;
  const owner1 = `owner_${room1.id}`;
  const allVis1 = [owner1, mArch.memberId, mReview.memberId, mDebug.memberId, mFront.memberId, mReg.memberId];

  // Seed 4 realistic messages matching UI-chat.png
  const insMsg = store.db.prepare(
    `INSERT INTO messages (
      id, room_id, seq, topic_id, round_id, from_member_id, from_display_name,
      from_product, from_avatar_color, visible_to_json, responders_json,
      reply_to_message_id, kind, text, references_json, source_delivery_id, created_at
    ) VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
  );

  insMsg.run(
    'msg_demo_01',
    room1.id,
    1,
    owner1,
    '你',
    'human',
    '#F4F0E5',
    JSON.stringify(allVis1),
    JSON.stringify([mArch.memberId]),
    null,
    'question',
    '场景切换时帧时间从 16 ms 跳到 42 ms。先讨论原因，不要改代码。',
    '[]',
    '2026-12-24T14:01:00.000Z',
  );
  insMsg.run(
    'msg_demo_02',
    room1.id,
    2,
    mArch.memberId,
    '架构',
    'codex',
    '#FFBF48',
    JSON.stringify(allVis1),
    '[]',
    null,
    'answer',
    '建议先分开看 CPU 和 GPU 时间。把资源上传和着色器编译标记在同一条时间线上，定位尖峰出现在哪一步。',
    '["msg_demo_01"]',
    '2026-12-24T14:02:00.000Z',
  );
  insMsg.run(
    'msg_demo_03',
    room1.id,
    3,
    mDebug.memberId,
    '排障',
    'antigravity',
    '#7FDECF',
    JSON.stringify(allVis1),
    '[]',
    'msg_demo_02',
    'answer',
    '这次尖峰出现在首次进入场景时。第二次加载只有 18 ms，更像是首次编译或缓存未命中。',
    '["msg_demo_02"]',
    '2026-12-24T14:03:00.000Z',
  );
  insMsg.run(
    'msg_demo_04',
    room1.id,
    4,
    mReview.memberId,
    '审查',
    'codex',
    '#E2DDC7',
    JSON.stringify(allVis1),
    '[]',
    'msg_demo_03',
    'answer',
    '还有一个变量。第二次进入时纹理也已驻留。建议先预热着色器，保留纹理冷启动，再对比两次采样。',
    '["msg_demo_03"]',
    '2026-12-24T14:04:00.000Z',
  );

  // Room 2 & Room 3 matching UI-chat.png left nav
  const room2 = store.createRoom({
    id: 'room_demo_mat',
    projectName: '星港计划',
    name: '材质工具开发',
    description: '只读材质撤销行为与热重载讨论',
    mode: 'demo',
    budgetTotal: 4,
  });
  const j2 = store.addMembersBatch(room2.id, [
    { bindingId: bFront.id, displayName: '前端', avatarColor: '#95BFEA', roleNote: '编辑器交互' },
    { bindingId: bReg.id, displayName: '回归', avatarColor: '#CCA8ED', roleNote: '回归测试计划' },
  ]);

  const room3 = store.createRoom({
    id: 'room_demo_arch',
    projectName: '星港计划',
    name: '项目架构评审',
    description: '跨应用会话协作与本地安全边界评审',
    mode: 'demo',
    budgetTotal: 4,
  });
  store.addMembersBatch(room3.id, [
    { bindingId: bArch.id, displayName: '架构', avatarColor: '#FFBF48', roleNote: '渲染管线拆分' },
    { bindingId: bReview.id, displayName: '审查', avatarColor: '#E2DDC7', roleNote: '资源缓存复核' },
  ]);

  // Seed 2 pending approvals matching UI-approvals.png
  store.createApproval({
    id: 'apr_demo_01',
    roomId: room1.id,
    memberId: mDebug.memberId,
    title: '导出首帧采样数据',
    toolName: '写入文件',
    relativePath: 'captures/frame-001.csv',
    scopeSummary: '新建 1 个文件，保留原始采样',
    riskLevel: 'medium',
    ttlMinutes: 60,
  });

  store.createApproval({
    id: 'apr_demo_02',
    roomId: room1.id,
    memberId: mReview.memberId,
    title: '读取编译日志',
    toolName: '读取文件',
    relativePath: 'logs/shader-compile.log',
    scopeSummary: '只读访问 1 个构建日志文件',
    riskLevel: 'low',
    ttlMinutes: 60,
  });

  // Seed 3 tasks & 1 conclusion matching UI-tasks.png
  store.createTask({
    id: 'task_demo_01',
    roomId: room1.id,
    sourceMessageId: 'msg_demo_04',
    sourceSeq: 4,
    title: '隔离着色器预热的影响',
    goal: '仅预热着色器并保持纹理冷启动，对比首次切场景帧时间',
    assigneeMemberId: mDebug.memberId,
    reviewerMemberId: mReview.memberId,
    status: 'in_progress',
  });

  store.createTask({
    id: 'task_demo_02',
    roomId: room1.id,
    sourceMessageId: 'msg_demo_01',
    sourceSeq: 1,
    title: '记录场景首次加载耗时',
    goal: '在同一条时间线输出 CPU 上传与 GPU 着色器编译标记',
    assigneeMemberId: mArch.memberId,
    reviewerMemberId: mDebug.memberId,
    status: 'in_review',
    evidence: '已采集 3 组冷启动 trace：首次着色器编译占 21.4 ms，纹理上传占 4.8 ms。',
  });

  store.createTask({
    id: 'task_demo_03',
    roomId: room2.id,
    sourceMessageId: null,
    sourceSeq: 3,
    title: '核对只读材质的撤销行为',
    goal: '确认只读材质在 Undo 栈中不产生脏状态',
    assigneeMemberId: j2[1].member!.memberId,
    reviewerMemberId: j2[0].member!.memberId,
    status: 'todo',
  });

  store.createConclusion({
    id: 'conc_demo_01',
    roomId: room1.id,
    title: '首帧尖峰优先排查着色器编译与纹理驻留',
    summary: '首次加载 42 ms 对比二次加载 18 ms，需通过着色器预热 + 纹理冷启动对照实验区分主因。',
    sourceMessageIds: ['msg_demo_02', 'msg_demo_03', 'msg_demo_04'],
    sourceSeqs: [2, 3, 4],
    openQuestions: ['纹理冷启动单独耗时尚未定量测量', '驱动级管线缓存是否跨进程共享待确认'],
  });
}
