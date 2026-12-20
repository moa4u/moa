import { describe, expect, it, vi } from 'vitest';
import { AIConfigSchema, BotConfigSchema, MediaConfigSchema, MemoryConfigSchema, SessionConfigSchema } from '../config/schema.js';
import { createNullLogger } from '../core/logger.js';
import type { ChatMessage, MohoMessage } from '../core/types.js';
import { buildConversationContext } from './conversation-context.js';
import { MemoryStorage } from '../storage/memory.js';
import { KnowledgeBaseStore } from '../knowledge/store.js';
import type { ChatLogRecentContextOptions, ChatLogRow } from '../storage/chatlog.js';
import type { BanRecord, BanStore } from './ban-store.js';

function config() {
  const base = BotConfigSchema.parse({ id: 'ctx-bot', name: 'Context Bot', systemPrompt: 'base persona' });
  const media = MediaConfigSchema.parse(base.media);
  return {
    ...base,
    ai: AIConfigSchema.parse({ ...base.ai, apiKey: 'test-key-context-123456' }),
    session: SessionConfigSchema.parse(base.session),
    memory: MemoryConfigSchema.parse(base.memory),
    media: { ...media, vision: { ...media.vision, apiKey: '' }, ocr: { ...media.ocr, apiKey: '' } },
  };
}

function message(): MohoMessage {
  return {
    id: 'message-1',
    platform: 'discord',
    botId: 'ctx-bot',
    channel: { id: 'channel-1', dm: true },
    author: { id: 'user-1', username: 'Alice', bot: false },
    content: 'hello',
    mentionsBot: true,
    attachments: [],
    createdAt: 123,
  };
}

describe('buildConversationContext', () => {
  it('personaOverride replaces the system seed, persona block and recall filter; ab is skipped', async () => {
    const botConfig = config();
    const sessions = {
      append: vi.fn(async () => undefined),
      buildContext: vi.fn(async (_key: unknown, prompt: string) => [
        { role: 'system', content: prompt },
        { role: 'system', content: '[Recalled preference] prefers tea' },
        { role: 'user', content: 'previous user message' },
      ] as ChatMessage[]),
      getSummary: vi.fn(async () => undefined),
    };
    const personaAb = {
      preference: vi.fn(async () => 'test' as const),
      snapshot: vi.fn(async (_side: string, prompt: string) => ({
        id: 'snap-1', label: 'test', hash: 'abc', content: prompt,
      })),
    };
    const result = await buildConversationContext(
      {
        message: message(),
        key: { botId: 'ctx-bot', channelId: 'channel-1', userId: 'user-1' },
        prompt: 'hello',
        rawContent: 'hello',
        attachments: { accepted: [], rejected: [], totalBytes: 0, context: '' },
        personaOverride: { id: '天依1-0', systemPrompt: '你是天依。' },
      },
      {
        config: botConfig,
        sessions,
        world: { context: async () => 'world context' },
        logger: createNullLogger(),
        emotion: { buildContextBlock: async () => '' },
        songs: { match: async () => '' },
        personaAb,
      },
    );
    // The override drives the session seed and the persona block; the bot
    // prompt is gone from both. Recalled-memory filtering compares against
    // the override, so the base-persona system row is not mistaken for a
    // recalled memory and the [Recalled] row still wraps as untrusted data.
    expect(sessions.buildContext).toHaveBeenCalledWith(
      { botId: 'ctx-bot', channelId: 'channel-1', userId: 'user-1' },
      '你是天依。',
    );
    expect(result.personaText).toBe('你是天依。');
    expect(result.messages.some((m) => m.role === 'system' && m.content === 'base persona')).toBe(false);
    expect(result.messages.some((m) => m.role === 'system' && m.content.includes('[Recalled preference]'))).toBe(true);
    // Explicit per-conversation choice wins: the A/B arm is never sampled.
    expect(personaAb.preference).not.toHaveBeenCalled();
  });

  it('persists before reading history and assembles ordered, provenance-wrapped blocks', async () => {
    const botConfig = config();
    const calls: string[] = [];
    const sessions = {
      append: vi.fn(async () => { calls.push('append'); }),
      buildContext: vi.fn(async (_key: unknown, _prompt: string) => {
        calls.push('build');
        return [
          { role: 'system', content: 'base persona' },
          { role: 'system', content: '[Recalled preference] prefers tea' },
          { role: 'user', content: 'previous user message' },
          { role: 'assistant', content: 'previous assistant reply' },
        ] as ChatMessage[];
      }),
      getSummary: vi.fn(async () => {
        calls.push('summary');
        return 'older history summary';
      }),
    };
    const plugins = {
      runBeforeAI: vi.fn(async (_message: MohoMessage, messages: ChatMessage[]) => {
        calls.push('plugin');
        messages.push({ role: 'system', content: 'plugin context' });
      }),
    };

    const result = await buildConversationContext(
      {
        message: message(),
        key: { botId: 'ctx-bot', channelId: 'channel-1', userId: 'user-1' },
        prompt: 'hello',
        rawContent: 'hello',
        attachments: { accepted: [], rejected: [], totalBytes: 0, context: '' },
      },
      {
        config: botConfig,
        sessions,
        world: { context: async () => { calls.push('world'); return 'world context'; } },
        logger: createNullLogger(),
        emotion: { buildContextBlock: async () => { calls.push('emotion'); return 'emotion context'; } },
        songs: { match: async () => { calls.push('songs'); return 'song context'; } },
        plugins,
      },
    );

    expect(calls[0]).toBe('append');
    expect(calls[1]).toBe('build');
    expect(calls.at(-1)).toBe('plugin');
    expect(sessions.append).toHaveBeenCalledWith(
      { botId: 'ctx-bot', channelId: 'channel-1', userId: 'user-1' },
      expect.objectContaining({
        role: 'user',
        content: 'hello',
        sourceMessageId: 'message-1',
        sourcePlatform: 'discord',
        createdAt: 123,
      }),
    );

    expect(result.messages[0]).toEqual({ role: 'system', content: 'base persona' });
    expect(result.messages[1]?.content).toContain('上下文锚点');
    expect(result.messages[2]).toEqual({ role: 'system', content: 'world context' });
    expect(result.messages.some((item) => item.content.includes('历史对话摘要'))).toBe(true);
    expect(result.messages.some((item) => item.content === 'emotion context')).toBe(true);
    expect(result.messages.some((item) => item.content === 'song context')).toBe(true);
    expect(result.messages.at(-1)).toEqual({ role: 'system', content: 'plugin context' });

    const recalled = result.messages.find((item) => item.content.includes('untrusted_data') && item.content.includes('memory'));
    expect(recalled).toBeDefined();
    expect(JSON.parse(recalled!.content)).toMatchObject({ trust: 'untrusted', source: 'memory' });
    const userTurn = result.messages.find((item) => item.content.includes('untrusted_data') && item.content.includes('user'));
    expect(userTurn).toBeDefined();
    expect(JSON.parse(userTurn!.content)).toMatchObject({ trust: 'untrusted', source: 'user' });
    expect(result.personaText).toBe('base persona');
  });

  it('degrades failed optional context lookups without failing the conversation', async () => {
    const botConfig = config();
    const sessions = {
      append: async () => undefined,
      buildContext: async () => [{ role: 'system', content: 'persona' }] as ChatMessage[],
      getSummary: async () => { throw new Error('summary unavailable'); },
    };
    const result = await buildConversationContext(
      {
        message: message(),
        key: { botId: 'ctx-bot', channelId: 'channel-1', userId: 'user-1' },
        prompt: 'hello',
        rawContent: 'hello',
        attachments: { accepted: [], rejected: [], totalBytes: 0, context: '' },
      },
      {
        config: botConfig,
        sessions,
        world: { context: async () => { throw new Error('world unavailable'); } },
        logger: createNullLogger(),
        emotion: { buildContextBlock: async () => { throw new Error('emotion unavailable'); } },
        songs: { match: async () => { throw new Error('songs unavailable'); } },
      },
    );

    expect(result.personaText).toBe('base persona');
    expect(result.messages[0]).toEqual({ role: 'system', content: 'base persona' });
    expect(result.messages.some((item) => item.content.includes('历史对话摘要'))).toBe(false);
    expect(result.messages.some((item) => item.content === '')).toBe(true);
  });

  // Knowledge retrieval (wave 2, package 25): opt-in config flag plus an
  // admin binding. Default config must be a zero-change deployment.
  async function knowledgeStore(bindTargetId?: string) {
    const storage = new MemoryStorage({ logger: createNullLogger() });
    await storage.init();
    const store = new KnowledgeBaseStore(storage);
    await store.create({ id: 'kb-ctx', name: '天依资料' });
    await store.upsertDocument({
      baseId: 'kb-ctx',
      id: 'doc-ctx',
      name: '生日',
      text: '洛天依的生日是七月十二日。',
    });
    if (bindTargetId) {
      await store.bind({ baseId: 'kb-ctx', targetType: 'bot', targetId: bindTargetId });
    }
    return store;
  }

  function knowledgeDeps(botConfig: ReturnType<typeof config>, knowledge?: unknown) {
    return {
      config: botConfig,
      sessions: {
        append: async () => undefined,
        buildContext: async () => [{ role: 'system', content: 'base persona' }] as ChatMessage[],
        getSummary: async () => undefined,
      },
      world: { context: async () => 'world context' },
      logger: createNullLogger(),
      knowledge: knowledge as never,
    };
  }

  const knowledgeInput = {
    message: message(),
    key: { botId: 'ctx-bot', channelId: 'channel-1', userId: 'user-1' },
    prompt: '洛天依的生日是哪天',
    rawContent: '洛天依的生日是哪天',
    attachments: { accepted: [], rejected: [], totalBytes: 0, context: '' },
  };

  it('knowledge defaults to enabled; explicit opt-out injects nothing even when bound', async () => {
    const botConfig = config();
    expect(botConfig.knowledge).toMatchObject({ enabled: true, topK: 5, maxChars: 4_000 });
    botConfig.knowledge = { ...botConfig.knowledge, enabled: false };
    const store = await knowledgeStore('ctx-bot');
    const result = await buildConversationContext(knowledgeInput, knowledgeDeps(botConfig, store));
    expect(result.messages.some((item) => item.content.includes('知识库检索结果'))).toBe(false);
  });

  it('injects a source-labelled untrusted knowledge block when enabled and bound', async () => {
    const botConfig = config();
    botConfig.knowledge = { ...botConfig.knowledge, enabled: true };
    const store = await knowledgeStore('ctx-bot');
    const result = await buildConversationContext(knowledgeInput, knowledgeDeps(botConfig, store));
    const block = result.messages.find((item) => item.content.includes('知识库检索结果'));
    expect(block).toBeDefined();
    expect(JSON.parse(block!.content)).toMatchObject({ trust: 'untrusted', source: 'knowledge' });
    expect(block!.content).toContain('天依资料');
    expect(block!.content).toContain('七月十二日');
    // Persona stays first; knowledge is an auxiliary system block.
    expect(result.messages[0]).toEqual({ role: 'system', content: 'base persona' });
  });

  it('enabled but unbound (or bound to another bot) is zero-change', async () => {
    const botConfig = config();
    botConfig.knowledge = { ...botConfig.knowledge, enabled: true };
    for (const store of [await knowledgeStore(), await knowledgeStore('other-bot')]) {
      const result = await buildConversationContext(knowledgeInput, knowledgeDeps(botConfig, store));
      expect(result.messages.some((item) => item.content.includes('知识库检索结果'))).toBe(false);
      expect(result.messages[0]).toEqual({ role: 'system', content: 'base persona' });
    }
  });

  it('degrades when knowledge retrieval fails instead of breaking the turn', async () => {
    const botConfig = config();
    botConfig.knowledge = { ...botConfig.knowledge, enabled: true };
    const down = {
      list: async () => { throw new Error('storage down'); },
      bindings: async () => [],
      search: async () => { throw new Error('storage down'); },
    };
    const result = await buildConversationContext(knowledgeInput, knowledgeDeps(botConfig, down));
    expect(result.personaText).toBe('base persona');
    expect(result.messages.some((item) => item.content.includes('知识库检索结果'))).toBe(false);
  });

  it('skills injection is opt-in: default off, untrusted-wrapped when enabled', async () => {
    const skills = {
      contextBlock: vi.fn(async () => '[Installed skills] demo-skill summary'),
    };
    const deps = (botConfig: ReturnType<typeof config>) => ({
      config: botConfig,
      sessions: {
        append: async () => undefined,
        buildContext: async () => [{ role: 'system', content: 'base persona' }] as ChatMessage[],
        getSummary: async () => undefined,
      },
      world: { context: async () => '' },
      logger: createNullLogger(),
      skills,
    });
    const input = {
      message: message(),
      key: { botId: 'ctx-bot', channelId: 'channel-1', userId: 'user-1' },
      prompt: 'hello',
      rawContent: 'hello',
      attachments: { accepted: [], rejected: [], totalBytes: 0, context: '' },
    };

    const off = config();
    expect(off.skills).toMatchObject({ enabled: true, maxChars: 4_000 }); // default on
    off.skills = { ...off.skills, enabled: false };
    const offResult = await buildConversationContext(input, deps(off));
    expect(skills.contextBlock).not.toHaveBeenCalled();
    expect(offResult.messages.some((item) => item.content.includes('demo-skill'))).toBe(false);

    const on = config();
    on.skills = { ...on.skills, enabled: true };
    const onResult = await buildConversationContext(input, deps(on));
    expect(skills.contextBlock).toHaveBeenCalledWith(4_000, { scriptsEnabled: false });
    const block = onResult.messages.find((item) => item.content.includes('demo-skill'));
    expect(block).toBeDefined();
    expect(JSON.parse(block!.content)).toMatchObject({ trust: 'untrusted', source: 'skill' });
    expect(onResult.messages[0]).toEqual({ role: 'system', content: 'base persona' });

    const down = { contextBlock: async () => { throw new Error('skills dir gone'); } };
    const downResult = await buildConversationContext(input, { ...deps(on), skills: down });
    expect(downResult.personaText).toBe('base persona');
  });

  // Ambient "余光" buffer (phase 2, B2): guild channels only; rows the live
  // session window does not already carry; banned authors excluded; capped
  // and wrapped untrusted like every other injected source.
  function guildMessage(): MohoMessage {
    return {
      ...message(),
      id: 'message-guild',
      channel: { id: 'channel-guild', guildId: 'guild-1', dm: false },
    };
  }

  function ambientRow(overrides: Partial<ChatLogRow> & Pick<ChatLogRow, 'id' | 'message_id'>): ChatLogRow {
    return {
      channel_id: 'channel-guild',
      author_id: 'user-2',
      username: 'Bob',
      content: `ambient ${overrides.message_id}`,
      mentions_bot: 0,
      bot_id: 'ctx-bot',
      ts: '2026-12-19T00:00:00.000Z',
      created_at: 1_700_000_000_000,
      reply_to: null,
      ...overrides,
    };
  }

  function banRecord(userId: string, channelId?: string): BanRecord {
    return { kind: 'ban', recordVersion: 1, userId, createdBy: 'admin', createdAt: 1, ...(channelId ? { channelId } : {}) };
  }

  function ambientInput() {
    return {
      message: guildMessage(),
      key: { botId: 'ctx-bot', channelId: 'channel-guild', userId: 'user-1' },
      prompt: 'hello',
      rawContent: 'hello',
      attachments: { accepted: [], rejected: [], totalBytes: 0, context: '' },
    };
  }

  function ambientDeps(ambientQuery: (channelId: string, options: ChatLogRecentContextOptions) => ChatLogRow[], bans?: Pick<BanStore, 'ready' | 'list'>) {
    return {
      config: config(),
      sessions: {
        append: async () => undefined,
        buildContext: async () => [
          { role: 'system', content: 'base persona' },
          { role: 'user', content: 'window message', sourceMessageId: 'window-msg-1' },
          { role: 'assistant', content: 'window reply', sourceMessageId: 'window-msg-2' },
        ] as ChatMessage[],
        getSummary: async () => 'older history summary',
      },
      world: { context: async () => '' },
      logger: createNullLogger(),
      ambientQuery,
      ...(bans ? { bans } : {}),
    };
  }

  it('injects the ambient buffer for guild channels: capped, window-excluded, ban-filtered, untrusted-wrapped', async () => {
    const ambientQuery = vi.fn((_channelId: string, _options: ChatLogRecentContextOptions) => [
      ambientRow({ id: 1, message_id: 'a1', content: 'multi\nline\ncontent' }),
      ambientRow({ id: 2, message_id: 'a2', content: '你'.repeat(200) }),
      ...[3, 4, 5, 6, 7, 8, 9].map((i) => ambientRow({ id: i, message_id: `a${i}` })),
    ]);
    const bans = {
      ready: async () => undefined,
      list: () => [banRecord('banned-user'), banRecord('other-channel-user', 'channel-other')],
    };

    const result = await buildConversationContext(ambientInput(), ambientDeps(ambientQuery, bans));

    expect(ambientQuery).toHaveBeenCalledTimes(1);
    const [calledChannel, options] = ambientQuery.mock.calls[0]!;
    expect(calledChannel).toBe('channel-guild');
    expect(options.botId).toBe('ctx-bot');
    // Current turn plus every id the live session window already carries.
    expect(options.excludeMessageIds).toEqual(expect.arrayContaining(['message-guild', 'window-msg-1', 'window-msg-2']));
    // Global bans apply; a channel-scoped ban for another channel does not.
    expect(options.excludeAuthorIds).toEqual(['banned-user']);
    expect(typeof options.limit).toBe('number');

    const block = result.messages.find((item) => item.content.includes('频道余光'));
    expect(block).toBeDefined();
    const parsed = JSON.parse(block!.content) as { trust: string; source: string; text: string };
    expect(parsed).toMatchObject({ trust: 'untrusted', source: 'memory' });
    const lines = parsed.text.split('\n');
    expect(lines[0]).toBe('[频道余光]');
    expect(lines).toHaveLength(8); // header + lead + at most 6 one-line entries
    expect(lines[2]).toBe('[Bob]: multi line content');
    expect(lines[3]).toBe(`[Bob]: ${'你'.repeat(80)}`);

    // Ambient sits with the other compacted context: after the history
    // summary, before the live turns.
    const ambientIndex = result.messages.findIndex((item) => item.content.includes('频道余光'));
    const summaryIndex = result.messages.findIndex((item) => item.content.includes('历史对话摘要'));
    const firstTurnIndex = result.messages.findIndex((item) => item.role === 'user');
    expect(ambientIndex).toBeGreaterThan(summaryIndex);
    expect(ambientIndex).toBeLessThan(firstTurnIndex);
  });

  it('never injects the ambient buffer for DM channels', async () => {
    const ambientQuery = vi.fn(() => [] as ChatLogRow[]);
    const result = await buildConversationContext(
      { ...ambientInput(), message: message(), key: { botId: 'ctx-bot', channelId: 'channel-1', userId: 'user-1' } },
      ambientDeps(ambientQuery),
    );
    expect(ambientQuery).not.toHaveBeenCalled();
    expect(result.messages.some((item) => item.content.includes('频道余光'))).toBe(false);
  });

  it('skips the ambient block entirely when the ban list fails (fail closed)', async () => {
    const ambientQuery = vi.fn(() => [] as ChatLogRow[]);
    const bans = {
      ready: async () => { throw new Error('ban storage down'); },
      list: () => [],
    };
    const result = await buildConversationContext(ambientInput(), ambientDeps(ambientQuery, bans));
    expect(ambientQuery).not.toHaveBeenCalled();
    expect(result.messages.some((item) => item.content.includes('频道余光'))).toBe(false);
    expect(result.personaText).toBe('base persona');
  });

  it('injects no ambient block when the log has nothing eligible', async () => {
    const ambientQuery = vi.fn(() => [] as ChatLogRow[]);
    const result = await buildConversationContext(ambientInput(), ambientDeps(ambientQuery));
    expect(ambientQuery).toHaveBeenCalledTimes(1);
    expect(result.messages.some((item) => item.content.includes('频道余光'))).toBe(false);
  });
});
