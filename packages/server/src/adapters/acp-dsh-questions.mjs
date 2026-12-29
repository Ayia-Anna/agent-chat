// Cordis extension loaded by one DSH ACP process. Keep JSON-RPC stdout untouched.
import { randomUUID } from 'node:crypto';

export const name = 'agent-chat-questions';

export function apply(ctx) {
  const pending = new Map();
  function answer(message) {
    if (message?.kind === 'agent-chat-answer') pending.get(message.id)?.(message.answers);
  }
  function close() {
    for (const finish of pending.values()) finish();
  }
  process.on('message', answer);
  process.once('disconnect', close);
  ctx.effect(() => () => {
    process.off('message', answer);
    process.off('disconnect', close);
    close();
  });
  ctx.on('user-questions/request', (request, next) => {
    if (!request.agent || !process.connected || !process.send) return next();
    const sessionId = String(request.agent.session.id);
    const id = randomUUID();
    const { signal, questions } = request;
    return new Promise((resolve, reject) => {
      function finish(answers) {
        if (!pending.delete(id)) return;
        signal?.removeEventListener('abort', cancel);
        if (answers) resolve({ answers });
        else
          reject(
            Object.assign(new Error('No answer received from Agent Chat'), {
              name: 'UserQuestionError',
              code: 'ASK_CANCELLED',
            }),
          );
      }
      function cancel() {
        finish();
        if (process.connected) process.send({ kind: 'agent-chat-cancel', sessionId, id }, () => {});
      }
      pending.set(id, finish);
      if (signal?.aborted) return finish();
      signal?.addEventListener('abort', cancel, { once: true });
      process.send({ kind: 'agent-chat-question', id, sessionId, questions }, (error) => {
        if (error) finish();
      });
    });
  });
}
