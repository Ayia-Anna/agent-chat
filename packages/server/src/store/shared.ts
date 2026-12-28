import crypto from 'node:crypto';
export const DEFAULT_ROOM_BUDGET = 20;

export function uid(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}
