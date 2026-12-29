import crypto from 'node:crypto';
export const DEFAULT_ROOM_BUDGET = 20;

export function roomBudgetLimit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw new RangeError('发言上限必须为正整数');
  return value;
}

export function uid(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}
