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
