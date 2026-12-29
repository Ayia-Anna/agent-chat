import { migrateFiles, startFiles, finishFiles } from './file-store.ts';
import { migrateDeliveryReasons } from './store/delivery-reasons.ts';
import { DEFAULT_ROOM_BUDGET } from './store/shared.ts';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
  `);
  try {
    initSchema(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

// Append-only migrations. Versions 1–4 also had unnumbered changes; v5
// consolidates those variants once before new databases take the fast path.
const migrations = [
  migrateToV1,
  migrateToV2,
  migrateFiles,
  migrateWorktrees,
  migrateToV5,
  migrateToV6,
  migrateToV7,
  migrateToV8,
  migrateToV9,
];

function schemaVersion(db: DatabaseSync): number {
  const version = Number(db.prepare('PRAGMA user_version').get()!.user_version);
  if (version < 0 || version > migrations.length)
    throw new Error('数据库版本高于当前程序，请更新 Agent Chat');
  return version;
}

export function initSchema(db: DatabaseSync): void {
  if (schemaVersion(db) === migrations.length) return;
  db.exec('BEGIN IMMEDIATE');
  startFiles(db);
  try {
    // Another process may have completed the upgrade while we waited.
    for (let version = schemaVersion(db); version < migrations.length; version++) {
      migrations[version](db);
      db.exec(`PRAGMA user_version = ${version + 1}`);
    }
    db.exec('COMMIT');
    finishFiles(db, true);
  } catch (error) {
    finishFiles(db, false);
    db.exec('ROLLBACK');
    throw error;
  }
}

function migrateToV9(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS pending_codex_forks(
 delivery_id TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
 thread_id TEXT NOT NULL,PRIMARY KEY(delivery_id,thread_id))`);
}

function migrateToV8(db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM pragma_table_info('rooms') WHERE name='budget_follows_default'").get())
    return;
  // Old top-ups grew the total indefinitely. Keep smaller legacy limits,
  // and never top up a partially used or exhausted room on upgrade.
  db.exec(`
    ALTER TABLE rooms ADD COLUMN budget_follows_default INTEGER NOT NULL DEFAULT 1;
    UPDATE rooms SET budget_follows_default=(budget_total>=${DEFAULT_ROOM_BUDGET}),
      budget_total=min(budget_total,${DEFAULT_ROOM_BUDGET}),
      budget_remaining=min(budget_remaining,budget_total,${DEFAULT_ROOM_BUDGET});
  `);
}

function migrateToV7(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS serialized_projects(folder_key TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS closed_turns(
      delivery_id TEXT PRIMARY KEY REFERENCES deliveries(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS delivery_prompts(
      delivery_id TEXT PRIMARY KEY REFERENCES deliveries(id) ON DELETE CASCADE,
      prefix TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS delivery_round_target ON deliveries(round_id,target_member_id);
    CREATE INDEX IF NOT EXISTS round_snapshot ON rounds(room_id,snapshot_seq);
  `);
}

function migrateToV6(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS codex_branches(
    delivery_id TEXT PRIMARY KEY REFERENCES deliveries(id) ON DELETE CASCADE,
    source_binding_id TEXT NOT NULL
  )`);
  // Client ids for in-turn answers only. Never store the answer text here.
  db.exec(`CREATE TABLE IF NOT EXISTS codex_answer_inputs(
    delivery_id TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
    input_id TEXT NOT NULL,
    PRIMARY KEY(delivery_id,input_id)
  )`);
  // A worker may outlive the HTTP service. Keep the question and its single
  // reply together until the owning adapter has consumed the reply.
  db.exec(`CREATE TABLE IF NOT EXISTS interactions(
    id TEXT PRIMARY KEY,
    delivery_id TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
    native_key TEXT NOT NULL,
    request_json TEXT NOT NULL,
    answer_json TEXT,
    owner_pid INTEGER,
    owner_key TEXT,
    alerted INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    UNIQUE(delivery_id,native_key)
  );
  CREATE TRIGGER IF NOT EXISTS clear_finished_interactions AFTER UPDATE OF state ON deliveries
  WHEN NEW.state NOT IN ('submitting','running','accepted','queued_not_woken','unknown_submit')
  BEGIN
    DELETE FROM interactions WHERE delivery_id=NEW.id;
  END;`);
}

function migrateToV2(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS isolated_sessions(native_key TEXT PRIMARY KEY,room_id TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS isolated_by_room ON isolated_sessions(room_id);
  `);
}

function migrateToV5(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS chat_rounds(
    round_id TEXT PRIMARY KEY REFERENCES rounds(id) ON DELETE CASCADE,
    policy TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0)`);
  db.exec(`CREATE TABLE IF NOT EXISTS turn_jobs(
    delivery_id TEXT PRIMARY KEY REFERENCES deliveries(id) ON DELETE CASCADE,
    pid INTEGER NOT NULL, response TEXT, notified INTEGER NOT NULL DEFAULT 0)`);
  db.exec(`CREATE TABLE IF NOT EXISTS delivery_supplements(
    delivery_id TEXT PRIMARY KEY REFERENCES deliveries(id) ON DELETE CASCADE,
    parent_id TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
    merged INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS supplements_parent ON delivery_supplements(parent_id);
    CREATE INDEX IF NOT EXISTS supplements_ready ON delivery_supplements(delivery_id) WHERE merged=1`);
  // Only newly committed messages enter the tray inbox. No history backfill.
  db.exec(`CREATE TABLE IF NOT EXISTS desktop_alerts(
    message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    mentioned INTEGER NOT NULL)`);
  db.exec(
    'CREATE TABLE IF NOT EXISTS inline_files (message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE)',
  );
  for (const table of ['projects', 'rooms']) {
    if (!db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name='pin_order'`).get())
      db.exec(`ALTER TABLE ${table} ADD COLUMN pin_order INTEGER NOT NULL DEFAULT 0`);
  }
  // Older custom projects stay unconfigured until the owner selects their folders.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('projects') WHERE name='folders_json'").get())
    db.exec("ALTER TABLE projects ADD COLUMN folders_json TEXT NOT NULL DEFAULT '[]'");
  db.exec(`CREATE TABLE IF NOT EXISTS session_invites (
    request_id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    fingerprint TEXT NOT NULL, state TEXT NOT NULL, native_id TEXT,
    member_id TEXT, selection TEXT, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS antigravity_session_projects (
    binding_id TEXT PRIMARY KEY REFERENCES bindings(id) ON DELETE CASCADE,
    project_id TEXT, roots TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS codex_session_projects (
    binding_id TEXT PRIMARY KEY REFERENCES bindings(id) ON DELETE CASCADE,
    project_id TEXT, roots TEXT NOT NULL, account_key TEXT NOT NULL
  );`);
  for (const [table, column, type] of [
    ['deliveries', 'reason_code', 'TEXT'],
    ['turn_jobs', 'cancel_requested_at', 'TEXT'],
    ['turn_jobs', 'cancel_result', 'TEXT'],
    ['delivery_supplements', 'supplement_text', 'TEXT'],
    ['projects', 'project_id', 'TEXT'],
    ['projects', 'revision', 'INTEGER NOT NULL DEFAULT 1'],
    ...['product', 'title', 'role_note', 'receipt', 'project_id', 'revision'].map((key) => [
      'session_invites',
      key,
      'TEXT',
    ]),
  ]) {
    if (!db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name=?`).get(column))
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  db.exec(`UPDATE projects SET project_id=lower(hex(randomblob(16))) WHERE project_id IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS project_identity ON projects(project_id);
    CREATE INDEX IF NOT EXISTS pending_invites ON session_invites(room_id,state);
    CREATE TABLE IF NOT EXISTS dispatch_limits(
      room_id TEXT REFERENCES rooms(id) ON DELETE CASCADE,product TEXT,ceiling INTEGER,used INTEGER NOT NULL,
      PRIMARY KEY(room_id,product)
    );
    CREATE TABLE IF NOT EXISTS role_templates(
      id TEXT PRIMARY KEY, mode TEXT NOT NULL, product TEXT NOT NULL, title TEXT NOT NULL,
      model TEXT, effort TEXT, roleNote TEXT NOT NULL, UNIQUE(mode,title)
    );`);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name='mentions_json'").get())
    db.exec("ALTER TABLE messages ADD COLUMN mentions_json TEXT NOT NULL DEFAULT '[]'");
  if (!db.prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name='audience'").get())
    db.exec('ALTER TABLE messages ADD COLUMN audience TEXT');
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='moderation'").get())
    db.exec("UPDATE moderation SET status='retired' WHERE status='pending'");
  db.exec(`CREATE TABLE IF NOT EXISTS context_sent(
    delivery_id TEXT PRIMARY KEY REFERENCES deliveries(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
    seqs TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS context_deliveries ON deliveries(target_member_id,binding_epoch,state);
    CREATE TABLE IF NOT EXISTS model_windows(
      product TEXT, model TEXT, tokens INTEGER NOT NULL, PRIMARY KEY(product,model));`);
  const legacyFolders = db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='native_folders'")
    .get();
  if (!db.prepare("SELECT 1 FROM pragma_table_info('members') WHERE name='allow_native_output'").get()) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS native_targets(
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        member_id TEXT NOT NULL REFERENCES members(member_id) ON DELETE CASCADE,
        PRIMARY KEY(message_id,member_id)
      );
      ALTER TABLE members ADD COLUMN allow_native_output INTEGER NOT NULL DEFAULT 1;
      UPDATE approvals SET status='expired',resolved_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE tool_name='native_output' AND status='pending';
    `);
    if (legacyFolders) {
      db.exec(`INSERT OR IGNORE INTO native_targets SELECT n.message_id,d.target_member_id FROM native_requests n
        JOIN deliveries d ON d.message_id=n.message_id JOIN native_folders f ON f.delivery_id=d.id`);
    }
  }
  // Only old databases with recorded folders need the opt-in cleanup service.
  if (legacyFolders && !db.prepare('SELECT 1 FROM native_folders LIMIT 1').get())
    db.exec('DROP TABLE native_folders');
  // Retire per-tool and model grants without changing isolated worktree preferences.
  db.exec(`UPDATE members SET auto_approve=(
    SELECT json_group_array(value) FROM json_each(members.auto_approve) WHERE value='worktree.write'
  ) WHERE auto_approve NOT IN ('[]','["worktree.write"]');
  UPDATE approvals SET status='expired',resolved_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE tool_name='acp.allow_once' AND status='pending';`);
  migrateDeliveryReasons(db);
}

function migrateToV1(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS private_sessions(native_key TEXT PRIMARY KEY,room_id TEXT UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS delivery_approvals(delivery_id TEXT PRIMARY KEY, approval_id TEXT UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS reviews(delivery_id TEXT PRIMARY KEY, outcome TEXT NOT NULL, resolved_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS bindings (
      id TEXT PRIMARY KEY,
      native_session_key TEXT NOT NULL,
      product TEXT NOT NULL,
      surface TEXT NOT NULL,
      store_locator TEXT NOT NULL,
      account_scope TEXT NOT NULL,
      store_namespace TEXT NOT NULL,
      native_session_id TEXT NOT NULL,
      session_tail TEXT NOT NULL,
      project_path TEXT NOT NULL,
      native_title TEXT NOT NULL,
      display_name TEXT NOT NULL,
      origin TEXT NOT NULL,
      online_state TEXT NOT NULL,
      capabilities_json TEXT NOT NULL,
      binding_epoch INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'active',
      is_demo INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_bindings_active_key
      ON bindings(native_session_key)
      WHERE status = 'active';

    CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY,
      project_name TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      mode TEXT NOT NULL DEFAULT 'demo',
      status TEXT NOT NULL DEFAULT 'active',
      budget_total INTEGER NOT NULL DEFAULT ${DEFAULT_ROOM_BUDGET},
      budget_remaining INTEGER NOT NULL DEFAULT ${DEFAULT_ROOM_BUDGET},
      deadline_at TEXT,
      active_topic_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS members (
      member_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      member_type TEXT NOT NULL,
      native_session_key TEXT,
      binding_id TEXT REFERENCES bindings(id),
      product TEXT NOT NULL,
      display_name TEXT NOT NULL,
      avatar_color TEXT NOT NULL,
      role_note TEXT NOT NULL DEFAULT '',
      origin TEXT NOT NULL,
      online_state TEXT NOT NULL DEFAULT 'auto_reply',
      tool_permission_label TEXT NOT NULL DEFAULT '沿用原窗口权限',
      muted INTEGER NOT NULL DEFAULT 0,
      paused INTEGER NOT NULL DEFAULT 0,
      can_write INTEGER NOT NULL DEFAULT 0,
      visible_from_seq INTEGER NOT NULL DEFAULT 0,
      joined_at TEXT NOT NULL,
      left_at TEXT
    );

    -- One active member per native session per room; unlimited sessions per product! (Section 07, T19)
    CREATE UNIQUE INDEX IF NOT EXISTS idx_members_active_session
      ON members(room_id, native_session_key)
      WHERE left_at IS NULL AND native_session_key IS NOT NULL;

    CREATE TABLE IF NOT EXISTS topics (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      mode TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      budget_reserved INTEGER NOT NULL DEFAULT 0,
      schedule_epoch INTEGER NOT NULL DEFAULT 1,
      deadline_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS rounds (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
      round_index INTEGER NOT NULL,
      mode TEXT NOT NULL,
      snapshot_seq INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS round_members (
      round_id TEXT NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
      member_id TEXT NOT NULL REFERENCES members(member_id) ON DELETE CASCADE,
      order_index INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      PRIMARY KEY (round_id, member_id)
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      topic_id TEXT,
      round_id TEXT,
      from_member_id TEXT NOT NULL REFERENCES members(member_id),
      from_display_name TEXT NOT NULL,
      from_product TEXT NOT NULL,
      from_avatar_color TEXT NOT NULL,
      visible_to_json TEXT NOT NULL,
      responders_json TEXT NOT NULL,
      reply_to_message_id TEXT,
      kind TEXT NOT NULL DEFAULT 'message',
      text TEXT NOT NULL,
      references_json TEXT NOT NULL DEFAULT '[]',
      source_delivery_id TEXT,
      idempotency_key TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(room_id, seq)
    );

    -- Publish-once invariant per delivery (Section 09, T08)
    CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_source_delivery
      ON messages(source_delivery_id)
      WHERE source_delivery_id IS NOT NULL;

    CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_idempotency
      ON messages(room_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL;

    CREATE TABLE IF NOT EXISTS deliveries (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      round_id TEXT NOT NULL,
      target_member_id TEXT NOT NULL REFERENCES members(member_id),
      binding_id TEXT NOT NULL REFERENCES bindings(id),
      binding_epoch INTEGER NOT NULL,
      schedule_epoch INTEGER NOT NULL DEFAULT 1,
      state TEXT NOT NULL,
      native_request_id TEXT,
      native_turn_id TEXT,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      envelope_text TEXT,
      candidate_text TEXT,
      error_text TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(message_id, target_member_id, round_id)
    );

    CREATE INDEX IF NOT EXISTS idx_message_author ON messages(from_member_id);
    CREATE INDEX IF NOT EXISTS idx_message_round ON messages(round_id, seq);
    CREATE INDEX IF NOT EXISTS idx_members_room ON members(room_id, left_at);
    CREATE INDEX IF NOT EXISTS idx_deliveries_room_created ON deliveries(room_id, created_at);
    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id TEXT,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cursors (
      adapter_key TEXT PRIMARY KEY,
      cursor_value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      member_id TEXT NOT NULL REFERENCES members(member_id),
      title TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      scope_summary TEXT NOT NULL,
      risk_level TEXT NOT NULL DEFAULT 'medium',
      expires_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      resolved_by TEXT,
      resolved_at TEXT,
      resolution_note TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS artifacts (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      allowed_members_json TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      expires_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS session_leases (
      native_session_key TEXT PRIMARY KEY,
      holder_id TEXT NOT NULL,
      lease_epoch INTEGER NOT NULL DEFAULT 1,
      expires_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pairings (
      code TEXT PRIMARY KEY,
      product TEXT NOT NULL,
      project_path TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 5,
      expires_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      claimed_native_session_id TEXT,
      claimed_title TEXT,
      binding_id TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pairing_claims (
      code TEXT PRIMARY KEY REFERENCES pairings(code) ON DELETE CASCADE,
      claim_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sidecar_claims (
      delivery_id TEXT PRIMARY KEY REFERENCES deliveries(id) ON DELETE CASCADE,
      receipt TEXT NOT NULL, claimed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tool_grants (
      delivery_id TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
      tool TEXT NOT NULL, expires_at TEXT NOT NULL,
      PRIMARY KEY(delivery_id, tool)
    );
    CREATE TABLE IF NOT EXISTS reply_challenges (
      delivery_id TEXT PRIMARY KEY REFERENCES deliveries(id) ON DELETE CASCADE,
      challenge TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_delivery_message ON deliveries(message_id);
    CREATE INDEX IF NOT EXISTS idx_queue_state ON deliveries(state,created_at);
    CREATE TABLE IF NOT EXISTS hook_evidence (
      id TEXT PRIMARY KEY,
      product TEXT NOT NULL,
      native_session_id TEXT NOT NULL,
      root_session_id TEXT,
      tool_name TEXT,
      cwd TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS connector_configs (
      product TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 1,
      custom_binary_path TEXT,
      endpoint_url TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS opencode_rule_snapshots (
      binding_id TEXT PRIMARY KEY REFERENCES bindings(id) ON DELETE CASCADE,
      original TEXT NOT NULL, applied TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS manager_requests(
      message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      member_id TEXT NOT NULL REFERENCES members(member_id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS native_requests(message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE);

    CREATE TABLE IF NOT EXISTS seat_avatars (
      member_id TEXT PRIMARY KEY REFERENCES members(member_id) ON DELETE CASCADE,
      id TEXT NOT NULL UNIQUE, mime TEXT NOT NULL, content BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS projects (
      mode TEXT NOT NULL, name TEXT NOT NULL COLLATE NOCASE, PRIMARY KEY(mode,name)
    );
    INSERT OR IGNORE INTO projects(mode,name) VALUES ('demo','默认项目'),('live','默认项目');
    UPDATE rooms SET project_name='默认项目' WHERE trim(project_name)='';
    INSERT OR IGNORE INTO projects(mode,name) SELECT mode,project_name FROM rooms;
    UPDATE rooms SET project_name=(SELECT name FROM projects WHERE mode=rooms.mode AND name=rooms.project_name)
      WHERE EXISTS(SELECT 1 FROM projects WHERE mode=rooms.mode AND name=rooms.project_name AND name COLLATE BINARY<>rooms.project_name);
    CREATE TABLE IF NOT EXISTS member_models (
      member_id TEXT PRIMARY KEY REFERENCES members(member_id) ON DELETE CASCADE,
      model TEXT, effort TEXT
    );
    CREATE TABLE IF NOT EXISTS session_models (
      binding_id TEXT PRIMARY KEY REFERENCES bindings(id) ON DELETE CASCADE,
      model TEXT, effort TEXT
    );
    CREATE TABLE IF NOT EXISTS message_files (
      id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, path TEXT NOT NULL,native INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS files_by_message ON message_files(message_id);
    CREATE TABLE IF NOT EXISTS preferences (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  const columns = db
    .prepare('PRAGMA table_info(members)')
    .all()
    .map((r) => r.name);
  if (!columns.includes('is_manager'))
    db.exec('ALTER TABLE members ADD COLUMN is_manager INTEGER NOT NULL DEFAULT 0');
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS room_manager ON members(room_id) WHERE is_manager=1 AND left_at IS NULL',
  );
  if (!columns.includes('avatar'))
    db.exec("ALTER TABLE members ADD COLUMN avatar TEXT NOT NULL DEFAULT 'auto'");
  if (!columns.includes('tool_scope'))
    db.exec("ALTER TABLE members ADD COLUMN tool_scope TEXT NOT NULL DEFAULT 'collaborate'");
  if (!columns.includes('auto_approve'))
    db.exec("ALTER TABLE members ADD COLUMN auto_approve TEXT NOT NULL DEFAULT '[]'");
  if (!columns.includes('approval_epoch')) db.exec('ALTER TABLE members ADD COLUMN approval_epoch INTEGER');
  if (!columns.includes('allow_exports'))
    db.exec('ALTER TABLE members ADD COLUMN allow_exports INTEGER NOT NULL DEFAULT 1');
}

// Keep existing checkouts and pending write approvals tied to their original room and member.
function migrateWorktrees(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS worktrees (
      id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      member_id TEXT NOT NULL REFERENCES members(member_id) ON DELETE CASCADE,
      repo TEXT NOT NULL, folder TEXT NOT NULL UNIQUE, base TEXT NOT NULL,
      allowed TEXT NOT NULL, verified TEXT, report TEXT, archived INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS worktrees_room ON worktrees(room_id);
    CREATE TABLE IF NOT EXISTS worktree_writes (
      approval_id TEXT PRIMARY KEY REFERENCES approvals(id) ON DELETE CASCADE,
      tree_id TEXT NOT NULL REFERENCES worktrees(id) ON DELETE CASCADE,
      filename TEXT NOT NULL, content TEXT NOT NULL, baseline TEXT NOT NULL, receipt TEXT
    );
  `);
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_trees'").get()) {
    db.exec(`
      INSERT INTO worktrees(id,room_id,member_id,repo,folder,base,allowed,verified,report,archived)
        SELECT w.task_id,t.room_id,t.assignee_member_id,w.repo,w.folder,w.base,w.allowed,w.verified,w.report,t.status='done'
        FROM task_trees w JOIN tasks t ON t.id=w.task_id;
      INSERT INTO worktree_writes
        SELECT w.approval_id,w.task_id,w.filename,w.content,w.baseline,w.receipt
        FROM task_writes w JOIN worktrees t ON t.id=w.task_id
        JOIN approvals a ON a.id=w.approval_id AND a.member_id=t.member_id AND a.room_id=t.room_id;
    `);
  }
  db.exec(`
    UPDATE members SET auto_approve=replace(auto_approve,'"task.write"','"worktree.write"');
    UPDATE approvals SET tool_name='worktree.write' WHERE tool_name='task.write';
    DROP TABLE IF EXISTS task_dispatches;
    DROP TABLE IF EXISTS task_writes;
    DROP TABLE IF EXISTS task_trees;
    DROP TABLE IF EXISTS tasks;
    DROP TABLE IF EXISTS conclusions;
  `);
}
