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

export function deliveryFeedback(state: string, error?: string | null, read?: boolean) {
  if (error === 'recovered_after_crash_needs_reconcile')
    return { label: '待核对', title: '重启后暂时无法确认本次提交的结果。请先查看原会话，避免重复发送。' };
  if(state==='queued_not_woken' && (error==='排队中'||error==='优先排队'))
    return {label:error,title:error==='排队中'?'上一轮结束后自动发送。':'正在尝试补充，无法插入时优先发送。'};
  if(state==='published' && error==='已合并')return {label:error,title:'本轮回复见后续补充消息。'};
  if(state==='published' && error==='已补充')return {label:error,title:'已并入上一轮，回复见原消息。'};
  if (error === 'member_left_room')
    return { label: '已离群', title: '该成员已经离开本群。' };
  if (error === 'pre_submit_guard_failed')
    return { label: '未投递', title: '发送前会话或群聊状态发生变化。' };
  if (error === 'topic_expired')
    return { label: '等待超时', title: '群聊已结束等待，原会话可能仍在执行。请先核对原会话。' };
  if (error === '选择不发言') return { label: '未发言', title: error };
  if (error === '人工结束等待' || error === 'stopped_by_user')
    return { label: '已停止等待', title: '已手动停止群聊等待，原会话可能仍在执行。' };
  if (read && ['accepted', 'running', 'submitting', 'queued_not_woken', 'unknown_submit'].includes(state))
    return { label: '已读待回复', title: '原会话已读取消息，正在等待回传。输入框空闲时，后台任务仍可能继续。' };
  return { label: DELIVERY_STATE_LABELS[state] ?? state, title: error || undefined };
}
