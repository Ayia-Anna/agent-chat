import type { InteractionAnswer, InteractionRequest } from '@agent-chat/shared';

const once = '仅本次允许';

export function approvalRequest(header: string, question: string): InteractionRequest {
  return {
    kind: 'approval',
    canSkip: false,
    questions: [
      {
        id: 'decision',
        header,
        question,
        allowText: false,
        options: [{ label: once }, { label: '拒绝' }],
      },
    ],
  };
}

export function approved(answer?: InteractionAnswer) {
  return answer?.answers?.decision?.[0] === once;
}
