import { startFiles, finishFiles } from './file-store.ts';
import * as rounds from './store/rounds.ts';
import { queueAlert } from './desktop-alerts.ts';
import { type MessageRecord, type RoomEventRecord } from '@agent-chat/shared';
import type { DatabaseSync } from 'node:sqlite';
import { nowIso } from './store/shared.ts';
import * as bindings from './store/bindings.ts';
import * as rooms from './store/rooms.ts';
import * as members from './store/members.ts';
import * as messages from './store/messages.ts';
import * as deliveries from './store/deliveries.ts';
import * as approvals from './store/approvals.ts';
import * as hosts from './store/hosts.ts';
import * as settings from './store/settings.ts';
export class RoomStore {
  readonly db: DatabaseSync;
  private listeners = new Set<(event: RoomEventRecord) => void>();

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private pendingEvents: RoomEventRecord[] | null = null;

  private notify(event: RoomEventRecord): void {
    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch {
        /* An observer cannot roll back a committed write. */
      }
    }
  }

  onEvent(fn: (event: RoomEventRecord) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emitEvent(roomId: string | null, eventType: string, payload: Record<string, unknown>): RoomEventRecord {
    const createdAt = nowIso();
    const res = this.db
      .prepare('INSERT INTO events (room_id, event_type, payload_json, created_at) VALUES (?, ?, ?, ?)')
      // The durable stream only invalidates views. Keep bodies and grants out of replay.
      .run(roomId, eventType, '{}', createdAt);
    const event: RoomEventRecord = {
      seq: Number(res.lastInsertRowid),
      roomId,
      eventType,
      payload,
      createdAt,
    };
    // Bound the replay window even for events written by detached workers.
    if (event.seq % 128 === 0) {
      this.db
        .prepare(
          'DELETE FROM events WHERE seq < (SELECT seq FROM events ORDER BY seq DESC LIMIT 1 OFFSET 1999)',
        )
        .run();
    }
    if (eventType === 'message.created' && payload.message)
      queueAlert(this, payload.message as MessageRecord);
    if (this.pendingEvents) this.pendingEvents.push(event);
    else this.notify(event);
    return event;
  }

  listEvents(roomId: string | null, afterSeq = 0, limit = 200): RoomEventRecord[] {
    const rows = (
      roomId
        ? this.db
            .prepare(
              'SELECT seq, room_id, event_type, created_at FROM events WHERE (room_id = ? OR room_id IS NULL) AND seq > ? ORDER BY seq ASC LIMIT ?',
            )
            .all(roomId, afterSeq, limit)
        : this.db
            .prepare(
              'SELECT seq, room_id, event_type, created_at FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?',
            )
            .all(afterSeq, limit)
    ) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      seq: Number(r.seq),
      roomId: (r.room_id as string | null) ?? null,
      eventType: String(r.event_type),
      payload: {},
      createdAt: String(r.created_at),
    }));
  }

  transaction<T>(fn: () => T): T {
    if (this.pendingEvents) return fn(); // nested operations share the outer commit
    this.db.exec('BEGIN IMMEDIATE');
    startFiles(this.db);
    const events: RoomEventRecord[] = [];
    this.pendingEvents = events;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      finishFiles(this.db, true);
      this.pendingEvents = null;
      for (const event of events) this.notify(event);
      return result;
    } catch (err) {
      this.pendingEvents = null;
      try {
        finishFiles(this.db, false);
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  // bindings
  readonly upsertBinding = bindings.upsertBinding;
  readonly getBinding = bindings.getBinding;
  readonly listBindings = bindings.listBindings;
  readonly revokeBinding = bindings.revokeBinding;
  readonly createPairing = bindings.createPairing;
  readonly getPairing = bindings.getPairing;
  readonly claimPairing = bindings.claimPairing;
  readonly confirmPairing = bindings.confirmPairing;

  // rooms
  readonly listProjects = rooms.listProjects;
  readonly getProjectFolders = rooms.getProjectFolders;
  readonly workspaceIndex = rooms.workspaceIndex;
  readonly editProject = rooms.editProject;
  readonly deleteProject = rooms.deleteProject;
  readonly editRoom = rooms.editRoom;
  readonly deleteRoom = rooms.deleteRoom;
  readonly createProject = rooms.createProject;
  readonly createRoom = rooms.createRoom;
  readonly getRoom = rooms.getRoom;
  readonly listRooms = rooms.listRooms;
  readonly updateRoom = rooms.updateRoom;
  readonly getLatestSeq = rooms.getLatestSeq;

  // members
  readonly addMembersBatch = members.addMembersBatch;
  readonly getMember = members.getMember;
  readonly listMembers = members.listMembers;
  readonly nativeTarget = members.nativeTarget;
  readonly updateMember = members.updateMember;
  readonly removeMember = members.removeMember;

  // messages
  readonly deliveryMap = messages.deliveryMap;
  readonly reservationMap = messages.reservationMap;
  readonly listMessages = messages.listMessages;
  readonly getMessage = messages.getMessage;

  // deliveries
  readonly getDelivery = deliveries.getDelivery;
  readonly releaseUnsent = deliveries.releaseUnsent;
  readonly updateDeliveryState = deliveries.updateDeliveryState;
  readonly publishDeliveryReply = deliveries.publishDeliveryReply;

  // approvals
  readonly createApproval = approvals.createApproval;
  readonly listApprovals = approvals.listApprovals;
  readonly resolveApproval = approvals.resolveApproval;

  // hosts
  readonly createArtifact = hosts.createArtifact;
  readonly readArtifact = hosts.readArtifact;
  readonly acquireSessionLease = hosts.acquireSessionLease;
  readonly releaseSessionLease = hosts.releaseSessionLease;
  readonly retrySidecarNotice = hosts.retrySidecarNotice;
  readonly acknowledgeSidecar = hosts.acknowledgeSidecar;
  readonly revokeHosting = rounds.revokeHosting;
  readonly roundPolicy = rounds.roundPolicy;
  readonly inlineRound = rounds.inlineRound;
  readonly roundRevoked = rounds.roundRevoked;
  readonly savePolicy = rounds.savePolicy;
  readonly refundBudget = rounds.refundBudget;
  readonly claimSidecar = hosts.claimSidecar;
  readonly recordHookEvidence = hosts.recordHookEvidence;
  readonly consumeHookEvidence = hosts.consumeHookEvidence;
  readonly verifyHookEvidence = hosts.verifyHookEvidence;

  // settings
  readonly setConnectorConfig = settings.setConnectorConfig;
  readonly getConnectorConfig = settings.getConnectorConfig;
  readonly setPreference = settings.setPreference;
  readonly getPreferences = settings.getPreferences;

  resetDemoData(): void {
    this.transaction(() => {
      this.db.exec(
        "DELETE FROM reviews WHERE delivery_id IN (SELECT id FROM deliveries WHERE room_id IN (SELECT id FROM rooms WHERE mode='demo'))",
      );
      this.db.exec("DELETE FROM isolated_sessions WHERE room_id IN (SELECT id FROM rooms WHERE mode='demo')");
      this.db.exec("DELETE FROM private_sessions WHERE room_id IN (SELECT id FROM rooms WHERE mode='demo')");
      this.db.exec("DELETE FROM events WHERE room_id IN (SELECT id FROM rooms WHERE mode = 'demo')");
      this.db.exec("DELETE FROM connector_configs WHERE product LIKE 'demo:%'");
      this.db.exec("DELETE FROM rooms WHERE mode = 'demo'");
      this.db.exec("DELETE FROM role_templates WHERE mode='demo'");
      this.db.exec("DELETE FROM projects WHERE mode='demo' AND name<>'默认项目'");
      this.db.exec("UPDATE projects SET pin_order=0 WHERE mode='demo'");
      this.db.exec('DELETE FROM bindings WHERE is_demo = 1');
      this.emitEvent(null, 'workspace.reset', {});
    });
  }
}
