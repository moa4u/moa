/**
 * SQLite-backed physical chat log.
 *
 * Lives in the SAME database file as the kv store (data/mohobot.db) so the
 * runtime has exactly one storage engine. SqliteStorage.init() attaches its
 * open handle here (see attachChatLogDb) so no second connection is created in
 * the running bot; standalone scripts that never build a SqliteStorage fall
 * back to lazily opening the default database path themselves.
 *
 * better-sqlite3 is synchronous: every function below is sync and cheap.
 */

import { mkdirSync } from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import { resolveDataDir } from '../core/data-dir.js';

type DatabaseHandle = InstanceType<typeof Database>;

/** One inbound message as handed to chatLogInsert(). */
export interface ChatLogInsert {
  channelId: string;
  messageId: string;
  authorId: string;
  username: string;
  content: string;
  mentionsBot: boolean;
  botId: string;
  /** ISO timestamp; defaults to now. */
  ts?: string;
  /** Epoch millis; defaults to now. */
  createdAt?: number;
  /**
   * Message id this message replies to or quotes, as seen by the adapter.
   * Optional so existing call sites compile unchanged; passing
   * MohoMessage.replyToId through the pipeline write path is a follow-up.
   */
  replyTo?: string;
}

/** One row as stored / returned by chatLogQuery(). */
export interface ChatLogRow {
  id: number;
  channel_id: string;
  message_id: string;
  author_id: string;
  username: string;
  content: string;
  mentions_bot: number;
  bot_id: string;
  ts: string;
  created_at: number;
  /** Always present on rows read from the database; hand-built rows may omit it. */
  reply_to?: string | null;
}

export const CHAT_LOG_TABLE_SQL = `CREATE TABLE IF NOT EXISTS chat_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id TEXT NOT NULL,
  message_id TEXT,
  author_id TEXT,
  username TEXT,
  content TEXT,
  mentions_bot INTEGER,
  bot_id TEXT,
  ts TEXT,
  created_at INTEGER
)`;

export const CHAT_LOG_INDEX_SQL =
  'CREATE INDEX IF NOT EXISTS idx_chat_log_channel_ts ON chat_log (channel_id, ts)';

const INSERT_SQL = `INSERT INTO chat_log
  (channel_id, message_id, author_id, username, content, mentions_bot, bot_id, ts, created_at, reply_to)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const ROW_COLUMN_SQL =
  'id, channel_id, message_id, author_id, username, content, mentions_bot, bot_id, ts, created_at, reply_to';
const QUERY_SQL = `SELECT ${ROW_COLUMN_SQL}
  FROM chat_log WHERE channel_id = ? ORDER BY id DESC LIMIT ?`;
const QUERY_BOT_SQL = `SELECT ${ROW_COLUMN_SQL}
  FROM chat_log WHERE channel_id = ? AND bot_id = ? ORDER BY id DESC LIMIT ?`;

/** Create the chat_log table + index on an already-open database. Idempotent. */
export function ensureChatLogSchema(db: DatabaseHandle): void {
  db.exec(CHAT_LOG_TABLE_SQL);
  db.exec(CHAT_LOG_INDEX_SQL);
  ensureReplyToColumn(db);
}

/**
 * chat_log gained a nullable reply_to column after the v1 baseline. The
 * CREATE TABLE statement above stays at the baseline shape because the
 * migration layer pins it (legacy fixtures and column-drift detection);
 * existing databases are extended in place with this guarded ALTER instead.
 * The column is nullable and purely additive, so no schema-version bump is
 * needed - migrations.ts accepts both the baseline shape and baseline plus
 * reply_to when re-validating.
 */
function ensureReplyToColumn(db: DatabaseHandle): void {
  const columns = db.prepare('PRAGMA table_info(chat_log)').all() as Array<{ name: string }>;
  if (columns.some((column) => column.name === 'reply_to')) return;
  db.exec('ALTER TABLE chat_log ADD COLUMN reply_to TEXT');
}

/** Default database file - identical to the sqlite storage driver default. */
export function defaultChatLogPath(): string {
  return path.join(resolveDataDir({ rootDir: process.env.MOHO_ROOT }), 'mohobot.db');
}

/** Handle donated by SqliteStorage; preferred over the fallback below. */
let attached: DatabaseHandle | undefined;
/** Fallback handle this module opened itself (scripts, tests, early boot). */
let owned: DatabaseHandle | undefined;

/** Share an open database with the chat log. Called by SqliteStorage.init(). */
export function attachChatLogDb(db: DatabaseHandle): void {
  ensureChatLogSchema(db);
  attached = db;
}

/** Drop a shared handle before it is closed. Called by SqliteStorage.close(). */
export function detachChatLogDb(db?: DatabaseHandle): void {
  if (db === undefined || attached === db) attached = undefined;
}

function resolveDb(): DatabaseHandle {
  if (attached !== undefined) return attached;
  if (owned !== undefined) return owned;
  const file = defaultChatLogPath();
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  ensureChatLogSchema(db);
  owned = db;
  return db;
}

/** Append one message. Synchronous; throws only on a real database error. */
export function chatLogInsert(row: ChatLogInsert): void {
  const db = resolveDb();
  const now = Date.now();
  db.prepare(INSERT_SQL).run(
    row.channelId,
    row.messageId,
    row.authorId,
    row.username,
    row.content,
    row.mentionsBot ? 1 : 0,
    row.botId,
    row.ts ?? new Date(now).toISOString(),
    typeof row.createdAt === 'number' && Number.isFinite(row.createdAt) ? Math.trunc(row.createdAt) : now,
    typeof row.replyTo === 'string' && row.replyTo.length > 0 ? row.replyTo : null,
  );
}

/** Most recent messages of a channel, newest first. */
export function chatLogQuery(channelId: string, limit = 50, botId?: string): ChatLogRow[] {
  const db = resolveDb();
  const n = Number.isFinite(limit) && limit > 0 ? Math.trunc(limit) : 50;
  return (botId ? db.prepare(QUERY_BOT_SQL).all(channelId, botId, n) : db.prepare(QUERY_SQL).all(channelId, n)) as ChatLogRow[];
}

/** Options for chatLogRecentContext(). Bounds are clamped, never trusted. */
export interface ChatLogRecentContextOptions {
  /**
   * Caller identity: only this bot's own rows are read. Ambient injection
   * must never leak another bot's (or the shared log's) channel history.
   */
  botId: string;
  /** Message ids the live session window and the current turn already carry. */
  excludeMessageIds?: string[];
  /** Author ids whose rows must never surface (banned users). */
  excludeAuthorIds?: string[];
  /** Max rows returned; clamped to [1, 100]. Default 20. */
  limit?: number;
  /** Only rows logged within the last maxAgeMs; clamped to [1min, 7d]. Default 24h. */
  maxAgeMs?: number;
}

const RECENT_CONTEXT_DEFAULT_LIMIT = 20;
const RECENT_CONTEXT_MAX_LIMIT = 100;
const RECENT_CONTEXT_DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const RECENT_CONTEXT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** SQL length guard for the NOT IN exclusion lists. */
const RECENT_CONTEXT_MAX_EXCLUSIONS = 200;

/**
 * Ambient layer for a channel: this bot's most recent rows that the live
 * session window does not already carry (window ids, current turn, and
 * banned authors are excluded through the options). Rows whose message_id
 * is NULL are skipped - they cannot be de-duplicated against the window.
 * Bounded by LIMIT, scoped to the calling bot + channel, returned oldest
 * first so callers can read the result as a timeline. Returns [] without
 * opening the fallback database when no handle is attached/owned yet - the
 * same contract as chatLogChannels().
 */
export function chatLogRecentContext(channelId: string, options: ChatLogRecentContextOptions): ChatLogRow[] {
  const db = attached ?? owned;
  if (db === undefined) return [];
  const limit = clampInt(options.limit, RECENT_CONTEXT_DEFAULT_LIMIT, 1, RECENT_CONTEXT_MAX_LIMIT);
  const maxAgeMs = clampInt(options.maxAgeMs, RECENT_CONTEXT_DEFAULT_MAX_AGE_MS, 60_000, RECENT_CONTEXT_MAX_AGE_MS);
  const where = ['channel_id = ?', 'bot_id = ?', 'created_at >= ?', 'message_id IS NOT NULL'];
  const params: Array<string | number> = [channelId, options.botId, Date.now() - maxAgeMs];
  const excludeMessageIds = uniqueIds(options.excludeMessageIds);
  if (excludeMessageIds.length > 0) {
    where.push(`message_id NOT IN (${excludeMessageIds.map(() => '?').join(', ')})`);
    params.push(...excludeMessageIds);
  }
  const excludeAuthorIds = uniqueIds(options.excludeAuthorIds);
  if (excludeAuthorIds.length > 0) {
    where.push(`author_id NOT IN (${excludeAuthorIds.map(() => '?').join(', ')})`);
    params.push(...excludeAuthorIds);
  }
  params.push(limit);
  const rows = db
    .prepare(`SELECT ${ROW_COLUMN_SQL} FROM chat_log WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`)
    .all(...params) as ChatLogRow[];
  return rows.reverse();
}

function uniqueIds(ids: string[] | undefined): string[] {
  const out: string[] = [];
  for (const id of ids ?? []) {
    if (typeof id === 'string' && id.length > 0 && !out.includes(id)) out.push(id);
    if (out.length >= RECENT_CONTEXT_MAX_EXCLUSIONS) break;
  }
  return out;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/**
 * Channel ids present in chat_log, most recently active first. Returns
 * [] without opening the fallback database file when no handle is
 * attached/owned yet (no SqliteStorage init, nothing inserted): callers
 * such as the v1 conversations domain must not create data/mohobot.db
 * as a side effect of listing.
 */
export function chatLogChannels(limit = 200): string[] {
  const db = attached ?? owned;
  if (db === undefined) return [];
  const n = Number.isFinite(limit) && limit > 0 ? Math.trunc(limit) : 200;
  const rows = db.prepare(
    'SELECT channel_id, MAX(id) AS last_id FROM chat_log GROUP BY channel_id ORDER BY last_id DESC LIMIT ?',
  ).all(n) as Array<{ channel_id: string }>;
  return rows.map((row) => row.channel_id).filter((id) => typeof id === 'string' && id.length > 0);
}

/** Remove persistent chat-log rows older than the configured retention period. */
export function chatLogPurgeExpired(retentionDays: number): number {
  const days = Number.isFinite(retentionDays) && retentionDays > 0 ? retentionDays : 30;
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  return resolveDb().prepare('DELETE FROM chat_log WHERE created_at IS NOT NULL AND created_at < ?').run(cutoff).changes;
}

/** Close only a handle this module opened itself. */
export function closeChatLogDb(): void {
  if (owned === undefined) return;
  try {
    owned.close();
  } catch {
    /* closing twice is not an error worth propagating */
  }
  owned = undefined;
}
