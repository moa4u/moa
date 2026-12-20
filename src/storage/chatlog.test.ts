import { existsSync } from 'node:fs';

import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';

import {
  CHAT_LOG_INDEX_SQL,
  CHAT_LOG_TABLE_SQL,
  attachChatLogDb,
  chatLogInsert,
  chatLogQuery,
  chatLogRecentContext,
  closeChatLogDb,
  defaultChatLogPath,
  detachChatLogDb,
  ensureChatLogSchema,
  type ChatLogInsert,
  type ChatLogRow,
} from './chatlog.js';

function insert(row: Partial<ChatLogInsert> & Pick<ChatLogInsert, 'messageId'>): void {
  chatLogInsert({
    channelId: 'chan-1',
    messageId: row.messageId,
    authorId: row.authorId ?? 'u1',
    username: row.username ?? 'alice',
    content: row.content ?? 'hello',
    mentionsBot: row.mentionsBot ?? false,
    botId: row.botId ?? 'bot-1',
    ...(row.replyTo !== undefined ? { replyTo: row.replyTo } : {}),
    ...(row.createdAt !== undefined ? { createdAt: row.createdAt } : {}),
  });
}

describe('chat_log reply_to', () => {
  const dbs: Array<InstanceType<typeof Database>> = [];

  afterEach(() => {
    while (dbs.length) {
      const db = dbs.pop()!;
      detachChatLogDb(db);
      try { db.close(); } catch { /* already closed */ }
    }
    closeChatLogDb();
  });

  it('round-trips replyTo through insert and query, defaulting to null', () => {
    const db = new Database(':memory:');
    dbs.push(db);
    attachChatLogDb(db);

    insert({ messageId: 'm1', replyTo: 'm0' });
    insert({ messageId: 'm2' });
    insert({ messageId: 'm3', replyTo: '' });

    const rows = chatLogQuery('chan-1', 10);
    expect(rows.map((row) => row.message_id)).toEqual(['m3', 'm2', 'm1']);
    expect(rows.find((row) => row.message_id === 'm1')?.reply_to).toBe('m0');
    expect(rows.find((row) => row.message_id === 'm2')?.reply_to).toBeNull();
    expect(rows.find((row) => row.message_id === 'm3')?.reply_to).toBeNull();
  });

  it('adds reply_to in place to a baseline table, idempotently, keeping rows', () => {
    const db = new Database(':memory:');
    dbs.push(db);
    // Baseline shape exactly as migration v1 creates it (no reply_to).
    db.exec(CHAT_LOG_TABLE_SQL);
    db.exec(CHAT_LOG_INDEX_SQL);
    db.prepare(`INSERT INTO chat_log (channel_id, message_id, author_id, username, content, mentions_bot, bot_id, ts, created_at)
      VALUES ('chan-1', 'legacy', 'u9', 'carol', 'old row', 0, 'bot-1', '2026-01-01', 1)`).run();

    ensureChatLogSchema(db);
    ensureChatLogSchema(db);

    const columns = (db.prepare('PRAGMA table_info(chat_log)').all() as Array<{ name: string }>).map((column) => column.name);
    expect(columns.filter((name) => name === 'reply_to')).toHaveLength(1);
    const legacy = db.prepare('SELECT * FROM chat_log WHERE message_id = ?').get('legacy') as ChatLogRow;
    expect(legacy.content).toBe('old row');
    expect(legacy.reply_to).toBeNull();

    attachChatLogDb(db);
    insert({ messageId: 'm1', replyTo: 'legacy' });
    const rows = chatLogQuery('chan-1', 10);
    expect(rows.find((row) => row.message_id === 'm1')?.reply_to).toBe('legacy');
  });
});

describe('chatLogRecentContext', () => {
  const dbs: Array<InstanceType<typeof Database>> = [];

  afterEach(() => {
    while (dbs.length) {
      const db = dbs.pop()!;
      detachChatLogDb(db);
      try { db.close(); } catch { /* already closed */ }
    }
    closeChatLogDb();
  });

  it('excludes the live window, banned authors, other bots, and stale rows, and caps the result', () => {
    const db = new Database(':memory:');
    dbs.push(db);
    attachChatLogDb(db);

    const hour = 60 * 60 * 1000;
    const now = Date.now();
    insert({ messageId: 'window-msg', createdAt: now - 1 * hour });
    insert({ messageId: 'banned-msg', authorId: 'banned-user', createdAt: now - 2 * hour });
    insert({ messageId: 'other-bot', botId: 'bot-2', createdAt: now - 3 * hour });
    insert({ messageId: 'stale', createdAt: now - 2 * 24 * hour });
    for (let i = 1; i <= 9; i += 1) insert({ messageId: `m${i}`, createdAt: now - (3 + i) * hour });

    const rows = chatLogRecentContext('chan-1', {
      botId: 'bot-1',
      excludeMessageIds: ['window-msg', 'm1'],
      excludeAuthorIds: ['banned-user'],
      limit: 6,
    });

    // Newest six eligible rows, oldest first so callers read a timeline.
    expect(rows.map((row) => row.message_id)).toEqual(['m4', 'm5', 'm6', 'm7', 'm8', 'm9']);
    const ids = rows.map((row) => row.message_id);
    expect(ids).not.toContain('window-msg');
    expect(ids).not.toContain('banned-msg');
    expect(ids).not.toContain('other-bot');
    expect(ids).not.toContain('stale');
    expect([...ids].sort()).toEqual(ids);
    expect(rows.every((row) => row.reply_to === null)).toBe(true);
  });

  it('returns reply_to on ambient rows', () => {
    const db = new Database(':memory:');
    dbs.push(db);
    attachChatLogDb(db);
    insert({ messageId: 'm0' });
    insert({ messageId: 'm1', replyTo: 'm0' });

    const rows = chatLogRecentContext('chan-1', { botId: 'bot-1' });
    expect(rows.map((row) => row.message_id)).toEqual(['m0', 'm1']);
    expect(rows[1]?.reply_to).toBe('m0');
  });

  it('returns [] without opening a fallback database when no handle is attached', () => {
    closeChatLogDb();
    const rows = chatLogRecentContext('chan-1', { botId: 'bot-1' });
    expect(rows).toEqual([]);
    expect(existsSync(defaultChatLogPath())).toBe(false);
  });
});
