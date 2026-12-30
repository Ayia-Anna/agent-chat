export * from './types.ts';
export * from './interaction-fields.ts';
export * from './paths.ts';
export * from './security.ts';

// canSubmit replaces the preflight marker atomically before any native send.
export function canRetryCodex(d: import('./types.ts').DeliveryRecord) {
  return (
    d.targetProduct === 'codex' &&
    d.state === 'failed' &&
    d.review === 'check' &&
    d.attemptCount === 1 &&
    d.nativeRequestId === 'preflight-' + d.id &&
    !d.nativeTurnId &&
    !d.recipientRead &&
    !d.candidateText &&
    !d.pendingForks &&
    !d.awaitingNativeExit
  );
}
