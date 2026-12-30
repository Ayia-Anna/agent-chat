export const PRODUCT_LABELS: Record<string, string> = {
  human: 'OWNER',
  codex: 'Codex',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
  'deepseek-harness': 'DeepSeek Harness',
  'kimi-code': 'Kimi Code',
};

export const DELIVERY_STATE_LABELS: Record<string, string> = {
  pending: '待投递',
  submitting: '提交中',
  accepted: '已受理',
  running: '执行中',
  candidate: '候选回复',
  published: '已回答',
  queued_not_woken: '已排队待唤醒',
  waiting_approval: '等审批',
  ambiguous: '待核对',
  unknown_submit: '状态未知',
  cancelled: '已取消',
  failed: '失败/超时',
};

export function deliveryFeedback(
  state: string,
  error?: string | null,
  read?: boolean,
  reason?: import('@agent-chat/shared').DeliveryReason | null,
) {
  if (state === 'submitting' && reason === 'codex_network')
    return { label: '连接重试中', title: '正在重新核对 Codex 原对话，最多自动重试两次。尚未发送。' };
  if (state === 'failed' && (reason === 'codex_network' || reason === 'codex_auth'))
    return {
      label: reason === 'codex_network' ? '未发送 · 连接异常' : '未发送 · 请检查登录',
      title: error ?? '未向原对话发送消息。',
    };
  if (state === 'failed' && (reason === 'codex_write' || reason === 'codex_model'))
    return {
      label: reason === 'codex_write' ? '未发送 · 无法写入' : '未发送 · 模型不符',
      title: error ?? '未向原对话发送消息。',
    };
  if (state === 'submitting' && reason === 'codex_write')
    return {
      label: '等待项目可写',
      title: 'Codex 桌面端持有原对话，暂时无法确认项目可写。尚未发送，自动复查两次。',
    };
  if (state === 'submitting' && reason === 'codex_model')
    return {
      label: '等待原对话',
      title: '桌面端当前模型或推理强度与成员设置不一致。尚未发送，自动复查两次。',
    };
  if (reason === 'crash_recovered')
    return { label: '待核对', title: '重启后暂时无法确认本次提交的结果。请先查看原会话，避免重复发送。' };
  if (state === 'queued_not_woken' && (reason === 'queued' || reason === 'priority_queued'))
    return {
      label: reason === 'queued' ? '排队中' : '优先排队',
      title:
        reason === 'queued'
          ? '等前面的任务完成后自动发送，届时会更新讨论上下文。'
          : '正在尝试补充，无法插入时优先发送。',
    };
  if (state === 'published' && reason === 'merged')
    return { label: '已合并', title: '本轮回复见后续补充消息。' };
  if (state === 'published' && reason === 'supplemented')
    return { label: '已补充', title: '已并入上一轮，回复见原消息。' };
  if (reason === 'member_left') return { label: '已离群', title: '该成员已经离开本群。' };
  if (reason === 'guard_failed') return { label: '未投递', title: '发送前会话或群聊状态发生变化。' };
  if (reason === 'topic_expired')
    return { label: '等待超时', title: '群聊已结束等待，原会话可能仍在执行。请先核对原会话。' };
  if (reason === 'passed' && error === '已拒绝计划，本轮未执行') return { label: '已拒绝计划', title: error };
  if (reason === 'passed') return { label: '已跳过', title: '该成员已收到消息，选择本轮不发言。' };
  if (reason === 'owner_closed' || reason === 'owner_stopped')
    return { label: '已停止等待', title: '已手动停止群聊等待，原会话可能仍在执行。' };
  if (read && ['accepted', 'running', 'submitting', 'queued_not_woken', 'unknown_submit'].includes(state))
    return {
      label: '已读待回复',
      title: '原会话已读取消息，正在等待回传。输入框空闲时，后台任务仍可能继续。',
    };
  return { label: DELIVERY_STATE_LABELS[state] ?? state, title: error || undefined };
}
