"use strict";

const { DatabaseSync } = require("node:sqlite");
const { existsSync, mkdirSync, readFileSync, statSync, chmodSync } = require("node:fs");
const { dirname, join } = require("node:path");
const { randomUUID } = require("node:crypto");
const history = require("./history-index.cjs");

const SCHEMA_VERSION = 1;
const MAX_DATABASE_PAGES = 65536;
const MAX_LEGACY_BYTES = 128 * 1024 * 1024;
const MAX_CANDIDATES = 256;

class HistoryStore {
  constructor(databasePath, { legacyPath = join(dirname(databasePath), "history-index.json") } = {}) {
    if (typeof databasePath !== "string" || !databasePath) throw new TypeError("历史数据库路径无效。");
    mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
    this.path = databasePath;
    this.securePermissions();
    this.closed = false;
    this.db = new DatabaseSync(databasePath);
    try {
      this.securePermissions();
      this.db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY;");
      this.securePermissions();
      this.db.exec(`PRAGMA max_page_count=${MAX_DATABASE_PAGES};`);
      this.initializeSchema();
      this.importLegacyOnce(legacyPath);
    } catch (error) {
      try { this.db.close(); } catch { /* 初始化失败时尽力关闭连接。 */ }
      this.closed = true;
      throw error;
    }
  }

  securePermissions() {
    if (process.platform === "win32") return;
    chmodSync(dirname(this.path), 0o700);
    for (const file of [this.path, `${this.path}-wal`, `${this.path}-shm`]) {
      if (existsSync(file)) chmodSync(file, 0o600);
    }
  }



  initializeSchema() {
    this.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS sessions (
          session_id TEXT PRIMARY KEY, scope TEXT NOT NULL, updated_at INTEGER NOT NULL,
          next_turn INTEGER NOT NULL DEFAULT 0, current_turn TEXT
        );
        CREATE TABLE IF NOT EXISTS records (
          id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, record_key TEXT NOT NULL,
          role TEXT NOT NULL, turn_id TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL,
          UNIQUE(session_id, record_key),
          FOREIGN KEY(session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS records_session_turn ON records(session_id, turn_id, at);
        CREATE INDEX IF NOT EXISTS records_time ON records(at, id);
        CREATE TABLE IF NOT EXISTS record_terms (
          record_id INTEGER NOT NULL, term TEXT NOT NULL,
          FOREIGN KEY(record_id) REFERENCES records(id) ON DELETE CASCADE,
          PRIMARY KEY(record_id, term)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS record_terms_lookup ON record_terms(term, record_id);
        CREATE TABLE IF NOT EXISTS directories (
          session_id TEXT NOT NULL, turn_id TEXT NOT NULL, directory_id TEXT NOT NULL,
          title TEXT NOT NULL, summary TEXT NOT NULL, keywords_json TEXT NOT NULL,
          at INTEGER NOT NULL, record_count INTEGER NOT NULL,
          PRIMARY KEY(session_id, turn_id),
          FOREIGN KEY(session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS directories_recent ON directories(session_id, at DESC);
        CREATE TABLE IF NOT EXISTS checkpoints (
          id TEXT PRIMARY KEY, session_id TEXT NOT NULL, at INTEGER NOT NULL,
          record_count INTEGER NOT NULL, summary TEXT NOT NULL, directory_ids_json TEXT NOT NULL,
          FOREIGN KEY(session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS checkpoints_recent ON checkpoints(session_id, at DESC);
        CREATE VIRTUAL TABLE IF NOT EXISTS record_fts USING fts5(text, tokenize='trigram');
        CREATE TRIGGER IF NOT EXISTS records_fts_insert AFTER INSERT ON records BEGIN
          INSERT INTO record_fts(rowid, text) VALUES (new.id, new.text);
        END;
        CREATE TRIGGER IF NOT EXISTS records_fts_delete AFTER DELETE ON records BEGIN
          INSERT INTO record_fts(record_fts, rowid, text) VALUES ('delete', old.id, old.text);
        END;
        CREATE TRIGGER IF NOT EXISTS records_fts_update AFTER UPDATE OF text ON records BEGIN
          INSERT INTO record_fts(record_fts, rowid, text) VALUES ('delete', old.id, old.text);
          INSERT INTO record_fts(rowid, text) VALUES (new.id, new.text);
        END;
        INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', '${SCHEMA_VERSION}');
        INSERT OR IGNORE INTO meta(key, value) VALUES ('legacy_imported', '0');
      `);
      const version = Number(this.db.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value);
      if (version !== SCHEMA_VERSION) throw new Error(`不支持的历史数据库版本：${version || "未知"}。`);
    });
  }

  transaction(run) {
    if (this.closed) throw new Error("历史数据库已关闭。");
    this.db.exec("BEGIN IMMEDIATE");
    let value;
    try {
      value = run();
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* 事务可能已回滚。 */ }
      throw error;
    }
    this.securePermissions();
    return value;
  }



  importLegacyOnce(legacyPath) {
    this.transaction(() => {
      const imported = this.db.prepare("SELECT value FROM meta WHERE key='legacy_imported'").get()?.value;
      if (imported === "1") return;
      if (existsSync(legacyPath)) {
        const size = statSync(legacyPath).size;
        if (size > MAX_LEGACY_BYTES) throw Object.assign(new Error("旧版历史文件过大，已保留原文件且未导入。"), { code: "HISTORY_LEGACY_TOO_LARGE" });
        const archive = history.normalizeArchive(JSON.parse(readFileSync(legacyPath, "utf8")));
        for (const session of Object.values(archive.sessions)) {
          this.db.prepare(`INSERT OR REPLACE INTO sessions(session_id, scope, updated_at, next_turn, current_turn)
            VALUES (?, ?, ?, ?, ?)`)
            .run(session.sessionId, history.cleanScope(session.scope), session.updatedAt || 0, session.nextTurn || 0, session.currentTurn || null);
          for (const record of session.records) this.insertRecordRow(session.sessionId, record);
          this.rebuildDirectories(session.sessionId);
          for (const checkpoint of session.checkpoints) this.insertCheckpoint(session.sessionId, checkpoint);
        }
        this.db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('updated_at', ?)").run(String(archive.updatedAt || 0));
        this.prune();
      }
      this.db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('legacy_imported', '1')").run();
    });
  }

  insertRecordRow(sessionId, record) {
    const inserted = this.db.prepare(`INSERT OR IGNORE INTO records(session_id, record_key, role, turn_id, text, at)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run(sessionId, record.id, record.role, record.turn, record.text, record.at || 0);
    if (Number(inserted.changes) === 0) return null;
    const rowId = Number(inserted.lastInsertRowid);
    const insertTerm = this.db.prepare("INSERT OR IGNORE INTO record_terms(record_id, term) VALUES (?, ?)");
    for (const term of new Set(history.tokenize(record.text))) insertTerm.run(rowId, term);
    return rowId;
  }

  rebuildDirectories(sessionId, onlyTurn = null) {
    const turns = onlyTurn === null ? this.db.prepare("SELECT DISTINCT turn_id FROM records WHERE session_id=?").all(sessionId).map(row => row.turn_id) : [onlyTurn];
    const insert = this.db.prepare(`INSERT INTO directories(session_id, turn_id, directory_id, title, summary, keywords_json, at, record_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id, turn_id) DO UPDATE SET directory_id=excluded.directory_id, title=excluded.title,
        summary=excluded.summary, keywords_json=excluded.keywords_json, at=excluded.at, record_count=excluded.record_count`);
    for (const turn of turns) {
      const records = this.db.prepare("SELECT record_key AS id, role, turn_id AS turn, text, at FROM records WHERE session_id=? AND turn_id=? ORDER BY id")
        .all(sessionId, turn);
      const directory = history.buildDirectory(sessionId, turn, records);
      insert.run(sessionId, turn, directory.id, directory.title, directory.summary, JSON.stringify(directory.keywords), directory.at, directory.recordCount);
    }
    this.db.prepare(`DELETE FROM directories WHERE session_id=? AND NOT EXISTS (
      SELECT 1 FROM records r WHERE r.session_id=directories.session_id AND r.turn_id=directories.turn_id)`)
      .run(sessionId);
    this.db.prepare(`DELETE FROM directories WHERE session_id=? AND turn_id IN (
      SELECT turn_id FROM directories WHERE session_id=? ORDER BY at DESC LIMIT -1 OFFSET ?)`)
      .run(sessionId, sessionId, history.LIMITS.maxDirectoriesPerSession);
  }

  insertCheckpoint(sessionId, checkpoint) {
    this.db.prepare(`INSERT OR REPLACE INTO checkpoints(id, session_id, at, record_count, summary, directory_ids_json)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run(checkpoint.id, sessionId, checkpoint.at || 0, checkpoint.recordCount || 0, checkpoint.summary || "",
        JSON.stringify(Array.isArray(checkpoint.directoryIds) ? checkpoint.directoryIds.slice(-16) : []));
  }

  prune(onlySessionId = null) {
    const maxRecords = history.LIMITS.maxRecordsPerSession;
    const sessions = onlySessionId
      ? this.db.prepare("SELECT session_id FROM sessions WHERE session_id=?").all(onlySessionId)
      : this.db.prepare("SELECT session_id FROM sessions").all();
    for (const { session_id: sessionId } of sessions) {
      const removedRecords = this.db.prepare(`DELETE FROM records WHERE session_id=? AND id IN (
        SELECT id FROM records WHERE session_id=? ORDER BY at DESC, id DESC LIMIT -1 OFFSET ?)`)
        .run(sessionId, sessionId, maxRecords);
      this.db.prepare(`DELETE FROM checkpoints WHERE session_id=? AND id IN (
        SELECT id FROM checkpoints WHERE session_id=? ORDER BY at DESC, id DESC LIMIT -1 OFFSET ?)`)
        .run(sessionId, sessionId, history.LIMITS.maxCheckpointsPerSession);
      if (Number(removedRecords.changes) > 0) this.rebuildDirectories(sessionId);
    }
    this.db.prepare(`DELETE FROM sessions WHERE session_id IN (
      SELECT session_id FROM sessions ORDER BY updated_at DESC LIMIT -1 OFFSET ?)`)
      .run(history.LIMITS.maxSessions);
    const changedSessions = new Set();
    while (Number(this.db.prepare("SELECT COALESCE(SUM(length(text)), 0) AS total FROM records").get().total) > history.LIMITS.maxTotalChars) {
      const oldest = this.db.prepare("SELECT session_id FROM records ORDER BY at, id LIMIT 1").get();
      if (!oldest) break;
      this.db.prepare("DELETE FROM records WHERE id=(SELECT id FROM records ORDER BY at, id LIMIT 1)").run();
      changedSessions.add(oldest.session_id);
    }
    for (const sessionId of changedSessions) this.rebuildDirectories(sessionId);

  }
  addRecord(payload = {}) {
    if (!history.validId(payload.sessionId)) return null;
    const sessionId = payload.sessionId;
    const now = Number.isFinite(payload.at) ? payload.at : Date.now();
    return this.transaction(() => {
      let state = this.db.prepare("SELECT session_id, scope, updated_at, next_turn, current_turn FROM sessions WHERE session_id=?").get(sessionId);
      if (!state) {
        this.db.prepare("INSERT INTO sessions(session_id, scope, updated_at, next_turn, current_turn) VALUES (?, ?, ?, 0, NULL)")
          .run(sessionId, history.cleanScope(payload.scope), now);
        state = { session_id: sessionId, scope: history.cleanScope(payload.scope), updated_at: now, next_turn: 0, current_turn: null };
      }
      const session = { sessionId, currentTurn: state.current_turn, nextTurn: Number(state.next_turn), records: [] };
      const { record } = history.recordFromPayload(session, payload, now);
      if (!record) return null;
      const existing = this.db.prepare("SELECT record_key AS id, role, turn_id AS turn, text, at FROM records WHERE session_id=? AND (record_key=? OR (role=? AND turn_id=? AND text=?)) LIMIT 1")
        .get(sessionId, record.id, record.role, record.turn, record.text);
      if (existing) return existing;
      this.db.prepare("UPDATE sessions SET scope=?, updated_at=?, next_turn=?, current_turn=? WHERE session_id=?")
        .run(history.cleanScope(payload.scope || state.scope), now, session.nextTurn, session.currentTurn, sessionId);
      this.insertRecordRow(sessionId, record);
      this.rebuildDirectories(sessionId, record.turn);
      this.db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('updated_at', ?)").run(String(now));
      this.prune(sessionId);
      return record;
    });
  }

  addCheckpoint(sessionId, at = Date.now()) {
    return this.transaction(() => {
      const exists = this.db.prepare("SELECT 1 AS found FROM sessions WHERE session_id=?").get(sessionId);
      if (!exists) return null;
      const directories = this.db.prepare("SELECT directory_id, title, summary FROM directories WHERE session_id=? ORDER BY at DESC LIMIT 16").all(sessionId).reverse();
      const count = Number(this.db.prepare("SELECT COUNT(*) AS count FROM records WHERE session_id=?").get(sessionId).count);
      const checkpoint = { id: `cp-${randomUUID()}`, at, recordCount: count,
        summary: directories.slice(-8).map(item => `${item.title}\n${item.summary}`).join("\n").slice(0, history.LIMITS.maxDirectoryChars),
        directoryIds: directories.map(item => item.directory_id) };
      this.insertCheckpoint(sessionId, checkpoint);
      this.db.prepare("UPDATE sessions SET updated_at=? WHERE session_id=?").run(at, sessionId);
      this.db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('updated_at', ?)").run(String(at));
      this.prune(sessionId);
      return checkpoint;
    });
  }

  search(query, options = {}) {
    const queryText = typeof query === "string" ? query.trim().slice(0, 512) : "";
    const tokens = [...new Set(history.tokenize(queryText))].slice(0, 32);
    if (!queryText || !tokens.length) return [];
    const scope = options.scope ? history.cleanScope(options.scope) : null;
    const limit = Math.max(1, Math.min(Number(options.limit) || history.LIMITS.maxHits, history.LIMITS.maxHits));
    const candidates = new Map();
    const placeholders = tokens.map(() => "?").join(",");
    const scopeClause = scope ? "AND s.scope=?" : "";
    const scopeParams = scope ? [scope] : [];
    const termRows = this.db.prepare(`SELECT r.id, COUNT(DISTINCT t.term) AS matched, r.at
      FROM records r JOIN sessions s ON s.session_id=r.session_id JOIN record_terms t ON t.record_id=r.id
      WHERE t.term IN (${placeholders}) ${scopeClause}
      GROUP BY r.id ORDER BY matched DESC, r.at DESC LIMIT ?`)
      .all(...tokens, ...scopeParams, MAX_CANDIDATES);
    for (const row of termRows) candidates.set(Number(row.id), row);
    if ([...queryText.normalize("NFKC")].length >= 3) {
      try {
        const phrase = `"${queryText.normalize("NFKC").replace(/"/g, '""')}"`;
        const ftsRows = this.db.prepare(`SELECT r.id, 0 AS matched, r.at FROM record_fts JOIN records r ON r.id=record_fts.rowid
          JOIN sessions s ON s.session_id=r.session_id WHERE record_fts MATCH ? ${scopeClause} ORDER BY r.at DESC LIMIT ?`)
          .all(phrase, ...scopeParams, MAX_CANDIDATES);
        for (const row of ftsRows) if (!candidates.has(Number(row.id))) candidates.set(Number(row.id), row);
      } catch { /* 双字中文检索由持久化 token 表兜底。 */ }
    }
    if (!candidates.size) return [];
    const ids = [...candidates.keys()];
    const rows = this.db.prepare(`SELECT r.id, r.session_id AS sessionId, s.scope, r.record_key AS recordId, r.role,
        r.turn_id AS turn, r.text, r.at, d.directory_id AS directoryId, d.title, d.summary, d.keywords_json AS keywordsJson
      FROM records r JOIN sessions s ON s.session_id=r.session_id
      LEFT JOIN directories d ON d.session_id=r.session_id AND d.turn_id=r.turn_id
      WHERE r.id IN (${ids.map(() => "?").join(",")}) ${scope ? "AND s.scope=?" : ""}`)
      .all(...ids, ...(scope ? [scope] : []));
    const queryTokens = history.tokenize(queryText).slice(0, 32);
    return rows.map(row => {
      let keywords = [];
      try { keywords = JSON.parse(row.keywordsJson || "[]"); } catch { /* 忽略损坏的目录词字段。 */ }
      const directory = row.directoryId ? { id: row.directoryId, title: row.title, summary: row.summary, keywords, at: row.at } : null;
      const record = { id: row.recordId, role: row.role, turn: row.turn, text: row.text, at: row.at };
      const score = history.scoreRecord(record, queryTokens, queryText, directory);
      return { sessionId: row.sessionId, scope: row.scope, recordId: row.recordId, role: row.role,
        turn: row.turn, text: row.text, at: row.at, score, directory };
    }).filter(hit => hit.score > 0).sort((a, b) => b.score - a.score || b.at - a.at).slice(0, limit);
  }

  recentDirectories(options = {}) {
    const scope = options.scope ? history.cleanScope(options.scope) : null;
    const limit = Math.max(1, Math.min(Number(options.limit) || 3, 8));
    const rows = this.db.prepare(`SELECT d.session_id AS sessionId, s.scope, d.directory_id AS id, d.turn_id AS turn,
        d.title, d.summary, d.keywords_json AS keywordsJson, d.at, d.record_count AS recordCount
      FROM directories d JOIN sessions s ON s.session_id=d.session_id ${scope ? "WHERE s.scope=?" : ""}
      ORDER BY d.at DESC LIMIT ?`)
      .all(...(scope ? [scope, limit] : [limit]));
    return rows.map(row => {
      let keywords = [];
      try { keywords = JSON.parse(row.keywordsJson || "[]"); } catch { /* 忽略损坏目录项。 */ }
      return { sessionId: row.sessionId, scope: row.scope, id: row.id, turn: row.turn, title: row.title,
        summary: row.summary, keywords, at: row.at, recordCount: row.recordCount };
    });
  }

  getRecord({ sessionId, recordId, scope } = {}) {
    if (typeof sessionId !== "string" || !sessionId || typeof recordId !== "string" || !recordId || typeof scope !== "string" || !scope) return null;
    return this.db.prepare(`SELECT r.session_id AS sessionId, s.scope, r.record_key AS recordId, r.role,
      r.turn_id AS turn, r.text, r.at FROM records r JOIN sessions s ON s.session_id=r.session_id
      WHERE r.session_id=? AND r.record_key=? AND s.scope=?`).get(sessionId, recordId, history.cleanScope(scope)) || null;
  }

  stats(options = {}) {
    const scope = options.scope ? history.cleanScope(options.scope) : null;
    const counts = scope ? this.db.prepare(`SELECT
      (SELECT COUNT(*) FROM sessions WHERE scope=?) AS sessions,
      (SELECT COUNT(*) FROM records r JOIN sessions s ON s.session_id=r.session_id WHERE s.scope=?) AS records,
      (SELECT COUNT(*) FROM directories d JOIN sessions s ON s.session_id=d.session_id WHERE s.scope=?) AS directories,
      (SELECT COUNT(*) FROM checkpoints c JOIN sessions s ON s.session_id=c.session_id WHERE s.scope=?) AS checkpoints,
      COALESCE((SELECT SUM(length(r.text)) FROM records r JOIN sessions s ON s.session_id=r.session_id WHERE s.scope=?), 0) AS textChars,
      COALESCE((SELECT MAX(updated_at) FROM sessions WHERE scope=?), 0) AS updatedAt`).get(scope, scope, scope, scope, scope, scope)
      : this.db.prepare(`SELECT
        (SELECT COUNT(*) FROM sessions) AS sessions,
        (SELECT COUNT(*) FROM records) AS records,
        (SELECT COUNT(*) FROM directories) AS directories,
        (SELECT COUNT(*) FROM checkpoints) AS checkpoints,
        COALESCE((SELECT SUM(length(text)) FROM records), 0) AS textChars,
        COALESCE((SELECT MAX(updated_at) FROM sessions), 0) AS updatedAt`).get();
    const pageCount = Number(this.db.prepare("PRAGMA page_count").get().page_count || 0);
    const pageSize = Number(this.db.prepare("PRAGMA page_size").get().page_size || 4096);
    let diskBytes = pageCount * pageSize;
    try { diskBytes += statSync(`${this.path}-wal`).size; } catch { /* WAL 文件不存在或已检查点。 */ }
    return { sessions: Number(counts.sessions), records: Number(counts.records), directories: Number(counts.directories),
      checkpoints: Number(counts.checkpoints), textChars: Number(counts.textChars), databaseBytes: scope ? null : diskBytes,
      index: "sqlite-fts5-trigram+token", updatedAt: Number(counts.updatedAt), limits: { ...history.LIMITS, maxDatabaseBytes: MAX_DATABASE_PAGES * pageSize } };
  }

  loadArchive() {
    const archive = history.emptyArchive();
    archive.updatedAt = Number(this.db.prepare("SELECT value FROM meta WHERE key='updated_at'").get()?.value || 0);
    for (const session of this.db.prepare("SELECT * FROM sessions ORDER BY updated_at").all()) {
      const item = { sessionId: session.session_id, scope: session.scope, updatedAt: session.updated_at,
        nextTurn: session.next_turn, currentTurn: session.current_turn, records: [], directory: [], checkpoints: [] };
      item.records = this.db.prepare("SELECT record_key AS id, role, turn_id AS turn, text, at FROM records WHERE session_id=? ORDER BY at, id")
        .all(session.session_id);
      item.directory = this.db.prepare(`SELECT directory_id AS id, turn_id AS turn, title, summary, keywords_json AS keywordsJson,
        at, record_count AS recordCount FROM directories WHERE session_id=? ORDER BY at`)
        .all(session.session_id).map(row => ({ ...row, keywords: JSON.parse(row.keywordsJson || "[]"), recordIds: [] }));
      item.checkpoints = this.db.prepare("SELECT id, at, record_count AS recordCount, summary, directory_ids_json AS directoryIdsJson FROM checkpoints WHERE session_id=? ORDER BY at")
        .all(session.session_id).map(row => ({ id: row.id, at: row.at, recordCount: row.recordCount, summary: row.summary, directoryIds: JSON.parse(row.directoryIdsJson || "[]") }));
      archive.sessions[item.sessionId] = item;
    }
    return archive;
  }

  close() {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }
}

module.exports = { HistoryStore, SCHEMA_VERSION, MAX_DATABASE_PAGES, MAX_LEGACY_BYTES };
