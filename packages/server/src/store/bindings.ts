import type { RoomStore } from '../store.ts';
import {
  buildNativeSessionKey,
  extractSessionTail,
  isSameWorkspacePath,
  normalizeWorkspacePath,
  generatePairingCode,
  type BindingRecord,
  type CapabilityDeclaration,
  type MemberOrigin,
  type OnlineState,
  type PairingRecord,
  type ProductId,
} from '@agent-chat/shared';
import crypto from 'node:crypto';
import { uid, nowIso } from './shared.ts';
// ==================== Bindings ====================

export function upsertBinding(
  this: RoomStore,
  input: {
    id?: string;
    product: ProductId;
    surface: string;
    storeLocator?: string;
    accountScope?: string;
    storeNamespace?: string;
    nativeSessionId: string;
    projectPath: string;
    nativeTitle: string;
    displayName: string;
    origin: MemberOrigin;
    onlineState: OnlineState;
    capabilities: CapabilityDeclaration;
    isDemo?: boolean;
  },
): BindingRecord {
  const storeLocator = input.storeLocator ?? 'local';
  const accountScope = input.accountScope ?? 'default';
  const storeNamespace = input.storeNamespace ?? 'default';
  const nativeSessionKey = buildNativeSessionKey({
    product: input.product,
    storeLocator,
    accountScope,
    storeNamespace,
    nativeSessionId: input.nativeSessionId,
  });
  const tail = extractSessionTail(input.nativeSessionId);
  const ts = nowIso();

  const existing = this.db
    .prepare('SELECT * FROM bindings WHERE native_session_key = ? AND status = ?')
    .get(nativeSessionKey, 'active') as Record<string, unknown> | undefined;

  if (existing && Boolean(existing.is_demo) !== Boolean(input.isDemo)) {
    throw new Error('原生会话已属于其他工作区');
  }
  if (existing) {
    this.db
      .prepare(
        `UPDATE bindings
           SET surface = ?, project_path = ?, native_title = ?, display_name = ?,
               origin = ?, online_state = ?, capabilities_json = ?, updated_at = ?
           WHERE id = ?`,
      )
      .run(
        input.surface,
        input.projectPath,
        input.nativeTitle,
        input.displayName,
        existing.origin === 'new_session' ? 'new_session' : input.origin,
        input.onlineState,
        JSON.stringify(input.capabilities),
        ts,
        String(existing.id),
      );
    return this.getBinding(String(existing.id))!;
  }

  const id = input.id ?? uid('bind');
  this.db
    .prepare(
      `INSERT INTO bindings (
          id, native_session_key, product, surface, store_locator, account_scope,
          store_namespace, native_session_id, session_tail, project_path,
          native_title, display_name, origin, online_state, capabilities_json,
          binding_epoch, status, is_demo, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'active', ?, ?, ?)`,
    )
    .run(
      id,
      nativeSessionKey,
      input.product,
      input.surface,
      storeLocator,
      accountScope,
      storeNamespace,
      input.nativeSessionId,
      tail,
      input.projectPath,
      input.nativeTitle,
      input.displayName,
      input.origin,
      input.onlineState,
      JSON.stringify(input.capabilities),
      input.isDemo ? 1 : 0,
      ts,
      ts,
    );
  return this.getBinding(id)!;
}

export function getBinding(this: RoomStore, id: string): BindingRecord | null {
  const row = this.db.prepare('SELECT * FROM bindings WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapBinding(row) : null;
}

export function listBindings(
  this: RoomStore,
  opts?: { product?: ProductId; isDemo?: boolean; includeRevoked?: boolean },
): BindingRecord[] {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (!opts?.includeRevoked) {
    clauses.push("status = 'active'");
  }
  if (opts?.product) {
    clauses.push('product = ?');
    params.push(opts.product);
  }
  if (opts?.isDemo !== undefined) {
    clauses.push('is_demo = ?');
    params.push(opts.isDemo ? 1 : 0);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = this.db
    .prepare(`SELECT * FROM bindings ${where} ORDER BY created_at ASC`)
    .all(...params) as Array<Record<string, unknown>>;
  return rows.map((r) => mapBinding(r));
}

export function revokeBinding(this: RoomStore, id: string): BindingRecord | null {
  const ts = nowIso();
  return this.transaction(() => {
    const b = this.getBinding(id);
    if (!b) return null;
    if (b.status === 'revoked') return b;
    this.db
      .prepare(
        "UPDATE bindings SET status = 'revoked', binding_epoch = binding_epoch + 1, updated_at = ? WHERE id = ?",
      )
      .run(ts, id);
    // Retire the old seats, including pending approvals. Re-discovery must not inherit authority.
    for (const seat of this.db
      .prepare('SELECT room_id,member_id FROM members WHERE binding_id=? AND left_at IS NULL')
      .all(id)) {
      this.removeMember(String(seat.room_id), String(seat.member_id));
    }
    this.emitEvent(null, 'binding.revoked', { bindingId: id, newEpoch: b.bindingEpoch + 1 });
    return this.getBinding(id);
  });
}

function mapBinding(r: Record<string, unknown>): BindingRecord {
  return {
    id: String(r.id),
    nativeSessionKey: String(r.native_session_key),
    product: String(r.product) as ProductId,
    surface: String(r.surface),
    storeLocator: String(r.store_locator),
    accountScope: String(r.account_scope),
    storeNamespace: String(r.store_namespace),
    nativeSessionId: String(r.native_session_id),
    sessionTail: String(r.session_tail),
    projectPath: String(r.project_path),
    nativeTitle: String(r.native_title),
    displayName: String(r.display_name),
    origin: String(r.origin) as MemberOrigin,
    onlineState: String(r.online_state) as OnlineState,
    capabilities: JSON.parse(String(r.capabilities_json)) as CapabilityDeclaration,
    bindingEpoch: Number(r.binding_epoch),
    status: String(r.status) as BindingRecord['status'],
    isDemo: Number(r.is_demo) === 1,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

// ==================== Pairings ====================

export function createPairing(this: RoomStore, product: ProductId, projectPath: string): PairingRecord {
  const code = generatePairingCode();
  const fingerprint = crypto
    .createHash('sha256')
    .update(`${code}:${product}:${projectPath}`)
    .digest('hex')
    .slice(0, 8)
    .toUpperCase();
  const ts = nowIso();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  this.db
    .prepare(
      `INSERT INTO pairings (code, product, project_path, fingerprint, attempts, max_attempts, expires_at, status, created_at)
         VALUES (?, ?, ?, ?, 0, 5, ?, 'pending', ?)`,
    )
    .run(code, product, projectPath, fingerprint, expiresAt, ts);
  return this.getPairing(code)!;
}

export function getPairing(this: RoomStore, code: string): PairingRecord | null {
  const row = this.db.prepare('SELECT * FROM pairings WHERE code = ?').get(code) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  return {
    code: String(row.code),
    product: String(row.product) as ProductId,
    projectPath: String(row.project_path),
    fingerprint: String(row.fingerprint),
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    expiresAt: String(row.expires_at),
    status: String(row.status) as PairingRecord['status'],
    claimedNativeSessionId: (row.claimed_native_session_id as string | null) ?? null,
    claimedTitle: (row.claimed_title as string | null) ?? null,
    bindingId: (row.binding_id as string | null) ?? null,
    createdAt: String(row.created_at),
  };
}

export function claimPairing(
  this: RoomStore,
  code: string,
  claim: {
    product: ProductId;
    nativeSessionId: string;
    rootSessionId?: string;
    nativeTitle: string;
    projectPath: string;
    surface: string;
    capabilities: CapabilityDeclaration;
  },
): { ok: boolean; error?: string; pairing?: PairingRecord } {
  return this.transaction(() => {
    const p = this.getPairing(code.trim().toUpperCase());
    if (!p) return { ok: false, error: '配对码不存在' };
    if (p.status !== 'pending') return { ok: false, error: `配对码已失效（状态：${p.status}）` };
    if (Date.now() > Date.parse(p.expiresAt)) {
      this.db.prepare("UPDATE pairings SET status = 'expired' WHERE code = ?").run(p.code);
      return { ok: false, error: '配对码已过期' };
    }
    if (p.attempts >= p.maxAttempts) {
      this.db.prepare("UPDATE pairings SET status = 'rejected' WHERE code = ?").run(p.code);
      return { ok: false, error: '配对尝试次数过多' };
    }
    // Reject subagent child sessions (Section 07)
    if (claim.rootSessionId && claim.rootSessionId !== claim.nativeSessionId) {
      this.db.prepare('UPDATE pairings SET attempts = attempts + 1 WHERE code = ?').run(p.code);
      return { ok: false, error: '拒绝子会话认领，请在根对话中完成配对' };
    }
    if (claim.product !== p.product) {
      this.db.prepare('UPDATE pairings SET attempts = attempts + 1 WHERE code = ?').run(p.code);
      return { ok: false, error: '配对码与目标产品不匹配' };
    }

    if (
      !claim.nativeSessionId.trim() ||
      (claim.projectPath &&
        !isSameWorkspacePath(
          normalizeWorkspacePath(p.projectPath),
          normalizeWorkspacePath(claim.projectPath),
        ))
    ) {
      this.db.prepare('UPDATE pairings SET attempts = attempts + 1 WHERE code = ?').run(p.code);
      return { ok: false, error: '会话 ID 为空或项目路径不匹配' };
    }
    // Unconfirmed claims must never create or change an active binding.
    this.db
      .prepare('INSERT INTO pairing_claims (code, claim_json) VALUES (?, ?)')
      .run(p.code, JSON.stringify(claim));
    this.db
      .prepare(
        "UPDATE pairings SET status='claimed', claimed_native_session_id=?, claimed_title=? WHERE code=?",
      )
      .run(claim.nativeSessionId, claim.nativeTitle, p.code);

    const updated = this.getPairing(p.code)!;
    this.emitEvent(null, 'pairing.claimed', { fingerprint: p.fingerprint });
    return { ok: true, pairing: updated };
  });
}

export function confirmPairing(
  this: RoomStore,
  code: string,
): { ok: boolean; error?: string; binding?: BindingRecord } {
  return this.transaction(() => {
    const p = this.getPairing(code.trim().toUpperCase());
    if (!p || p.status !== 'claimed') return { ok: false, error: '配对未认领或已使用' };
    if (Date.now() >= Date.parse(p.expiresAt)) {
      this.db.prepare("UPDATE pairings SET status='expired' WHERE code=?").run(p.code);
      this.db.prepare('DELETE FROM pairing_claims WHERE code=?').run(p.code);
      return { ok: false, error: '配对已过期' };
    }
    const row = this.db.prepare('SELECT claim_json FROM pairing_claims WHERE code=?').get(p.code);
    if (!row) return { ok: false, error: '请重新配对' };
    const claim: Parameters<RoomStore['claimPairing']>[1] = JSON.parse(String(row.claim_json));
    const binding = this.upsertBinding({
      product: p.product,
      surface: claim.surface,
      nativeSessionId: claim.nativeSessionId,
      projectPath: p.projectPath,
      nativeTitle: claim.nativeTitle,
      displayName:
        claim.nativeTitle.slice(0, 14) || p.product + '-' + extractSessionTail(claim.nativeSessionId),
      origin: 'original',
      onlineState: claim.capabilities.wake === 'verified' ? 'auto_reply' : 'manual_collect',
      capabilities: claim.capabilities,
      isDemo: false,
    });
    this.db
      .prepare("UPDATE pairings SET status='confirmed', binding_id=? WHERE code=?")
      .run(binding.id, p.code);
    this.db.prepare('DELETE FROM pairing_claims WHERE code=?').run(p.code);
    this.emitEvent(null, 'pairing.confirmed', { bindingId: binding.id });
    return { ok: true, binding };
  });
}
