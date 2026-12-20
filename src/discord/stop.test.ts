import { describe, expect, it, vi } from 'vitest';

import { AIConfigSchema, BotConfigSchema, MediaConfigSchema, MemoryConfigSchema, SessionConfigSchema } from '../config/schema.js';
import { EventBus } from '../core/event.js';
import { createNullLogger } from '../core/logger.js';
import type { MohoMessage } from '../core/types.js';
import { MessagePipeline } from '../pipeline/pipeline.js';
import { ChatTraceStore } from '../pipeline/chat-trace.js';
import { TopicBuffer } from '../pipeline/topic-buffer.js';
import type { SessionManagerLike } from '../session/types.js';
import { buildStopCancelMessage, GenerationTracker, isStopCommand, StopRequestHandler } from './stop.js';

const message = (overrides: Partial<MohoMessage> = {}): MohoMessage => ({
  id: 'm1',
  platform: 'discord',
  botId: 'main',
  channel: { id: 'c', dm: false },
  author: { id: 'ua', username: 'a', bot: false },
  content: '/stop',
  mentionsBot: false,
  attachments: [],
  createdAt: 1,
  ...overrides,
});

describe('isStopCommand', () => {
  it('matches the exact whole-message command', () => {
    expect(isStopCommand('/stop')).toBe(true);
    expect(isStopCommand('  /stop  ')).toBe(true);
    expect(isStopCommand('/STOP')).toBe(true);
    expect(isStopCommand('@bot /stop'.replace('@bot ', ''))).toBe(true);
  });

  it('never matches ordinary text or partial commands', () => {
    expect(isStopCommand('/stop now')).toBe(false);
    expect(isStopCommand('/stops')).toBe(false);
    expect(isStopCommand('stop')).toBe(false);
    expect(isStopCommand('/停止')).toBe(false);
    expect(isStopCommand('')).toBe(false);
    expect(isStopCommand('/stop\n加上别的话')).toBe(false);
  });
});

describe('buildStopCancelMessage', () => {
  it('builds an empty mention-only turn in the caller channel', () => {
    const real = message({ id: 'm9', replyToId: 'm0', mentionsBot: false, attachments: [{ id: 'a', url: 'https://x/y.png' }] });
    const cancel = buildStopCancelMessage(real);
    expect(cancel.id).toBe('m9-stop');
    expect(cancel.content).toBe('');
    expect(cancel.mentionsBot).toBe(true);
    expect(cancel.replyToId).toBeUndefined();
    expect(cancel.attachments).toEqual([]);
    // Caller identity and channel are preserved: the cancel can only touch
    // the session key the caller already shares.
    expect(cancel.channel).toEqual(real.channel);
    expect(cancel.author).toEqual(real.author);
    expect(cancel.botId).toBe('main');
    expect(cancel.createdAt).toBe(1);
  });
});

describe('GenerationTracker', () => {
  it('tracks live generations from trace stages', () => {
    const tracker = new GenerationTracker();
    expect(tracker.inFlight('c')).toBe(false);
    tracker.observe('c', 'model_started', 1000);
    expect(tracker.inFlight('c', 2000)).toBe(true);
    tracker.observe('c', 'delta', 2001);
    expect(tracker.inFlight('c', 2002)).toBe(true);
    tracker.observe('c', 'delivered', 2100);
    expect(tracker.inFlight('c', 2200)).toBe(false);
  });

  it('isolates keys and expires stale entries', () => {
    const tracker = new GenerationTracker();
    tracker.observe('c:ua', 'model_started', 1000);
    expect(tracker.inFlight('c:ub', 2000)).toBe(false);
    // 10 minutes of staleness by default.
    expect(tracker.inFlight('c:ua', 1000 + 10 * 60_000 + 1)).toBe(false);
    tracker.observe('c:ua', 'model_started', 1000);
    expect(tracker.inFlight('c:ua', 1000 + 10 * 60_000)).toBe(true);
    tracker.observe('c:ua', 'aborted', 1100);
    expect(tracker.inFlight('c:ua', 1200)).toBe(false);
  });
});

describe('StopRequestHandler', () => {
  it('watches this bot only and acknowledges the in-flight state', async () => {
    const events = new EventBus();
    const acks: string[] = [];
    const handler = new StopRequestHandler({
      botId: 'main',
      events,
      logger: createNullLogger(),
      send: async (out) => { acks.push(out.content); },
      userScopedSessions: true,
    });
    events.emit('chat:trace', { botId: 'main', traceId: 't', messageId: 'm', channelId: 'c', userId: 'ua', event: { at: 0, stage: 'model_started' } });
    events.emit('chat:trace', { botId: 'other', traceId: 't', messageId: 'm', channelId: 'c', userId: 'ub', event: { at: 0, stage: 'model_started' } });
    await handler.handle(message({ author: { id: 'ua', username: 'a', bot: false } }));
    expect(acks).toEqual(['已停止当前回复。']);
    // The other bot's generation never counts for this gateway.
    await handler.handle(message({ author: { id: 'ub', username: 'b', bot: false } }));
    expect(acks).toEqual(['已停止当前回复。', '当前没有正在生成的回复。']);
    handler.dispose();
  });

  it('emits the cancellation turn instead of the /stop text', async () => {
    const events = new EventBus();
    const created: MohoMessage[] = [];
    events.on('message:create', ({ message }) => { created.push(message); });
    const handler = new StopRequestHandler({
      botId: 'main',
      events,
      logger: createNullLogger(),
      send: async () => {},
      userScopedSessions: false,
    });
    await handler.handle(message({ content: '/stop' }));
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ id: 'm1-stop', content: '', mentionsBot: true });
    expect(created[0]?.channel.id).toBe('c');
  });

  it('contains send failures', async () => {
    const events = new EventBus();
    const created: MohoMessage[] = [];
    events.on('message:create', ({ message }) => { created.push(message); });
    const handler = new StopRequestHandler({
      botId: 'main',
      events,
      logger: createNullLogger(),
      send: async () => { throw new Error('gateway offline'); },
      userScopedSessions: true,
    });
    await expect(handler.handle(message())).resolves.toBeUndefined();
    expect(created).toHaveLength(1);
    handler.dispose();
  });

  it('stops observing after dispose', async () => {
    const events = new EventBus();
    const acks: string[] = [];
    const handler = new StopRequestHandler({
      botId: 'main',
      events,
      logger: createNullLogger(),
      send: async (out) => { acks.push(out.content); },
      userScopedSessions: true,
    });
    handler.dispose();
    events.emit('chat:trace', { botId: 'main', traceId: 't', messageId: 'm', channelId: 'c', userId: 'ua', event: { at: 0, stage: 'model_started' } });
    await handler.handle(message());
    expect(acks).toEqual(['当前没有正在生成的回复。']);
  });
});

describe('/stop end to end through the real pipeline', () => {
  const config = (() => {
    const base = BotConfigSchema.parse({ id: 'main', rateLimit: { enabled: false } });
    return {
      ...base,
      ai: AIConfigSchema.parse({ ...base.ai, apiKey: 'test-key-123456', maxTokens: 0, stream: true }),
      session: SessionConfigSchema.parse({ ...base.session, persist: false }),
      memory: MemoryConfigSchema.parse(base.memory),
      media: { ...MediaConfigSchema.parse(base.media), vision: { ...MediaConfigSchema.parse(base.media).vision, apiKey: '' }, ocr: { ...MediaConfigSchema.parse(base.media).ocr, apiKey: '' } },
    };
  })();

  function harness() {
    const history: Array<{ role: 'user' | 'assistant'; content: string }> = [];
    const sessions: SessionManagerLike = {
      async get() { return { key: 'k', botId: 'main', channelId: 'c', userId: 'ua', messages: history, updatedAt: Date.now() }; },
      async append(_key, message) { if (message.role !== 'system') history.push({ role: message.role, content: message.content }); },
      async buildContext(_key, systemPrompt) { return [{ role: 'system', content: systemPrompt }, ...history]; },
      async clear() { history.length = 0; },
      async sweep() { return 0; },
      size() { return 1; },
    };
    const calls: string[] = [];
    const sent: string[] = [];
    const acks: string[] = [];
    let releaseFirst: (() => void) | undefined;
    let markFirstStarted: (() => void) | undefined;
    let firstStartedFlag = false;
    const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
    const provider = {
      name: 'test',
      model: 'test',
      async chat(messages: Array<{ role: string; content: string }>) {
        const users = messages.filter((m) => m.role === 'user');
        const raw = users.at(-1)?.content ?? '';
        const prompt = raw.includes('"untrusted_data"') ? (JSON.parse(raw).text ?? raw) : raw;
        calls.push(prompt);
        if (prompt === 'first') {
          firstStartedFlag = true;
          markFirstStarted?.();
          await firstBlocked;
        }
        return { content: `\`\`\`reply-plan\n{"action":"reply","style":"chat","segments":[{"text":"reply:${prompt}"}]}\n\`\`\``, model: 'test', ms: 0 };
      },
      async health() { return { ok: true }; },
    };
    const events = new EventBus();
    const traces = new ChatTraceStore();
    // Runtime-style wiring: message:create feeds the pipeline directly.
    let last: Promise<unknown> | undefined;
    events.on('message:create', ({ message }) => { last = Promise.resolve(pipeline.handle(message)).catch(() => {}); });
    const pipeline = new MessagePipeline({
      config,
      topicBuffer: new TopicBuffer({ quietMs: 5 }),
      provider,
      sessions,
      events,
      logger: createNullLogger(),
      traces,
      send: async (out) => { sent.push(out.content); },
    });
    const handler = new StopRequestHandler({
      botId: 'main',
      events,
      logger: createNullLogger(),
      send: async (out) => { acks.push(out.content); },
      userScopedSessions: config.session.scope === 'user',
    });
    // Awaits the most recent message:create turn (the cancel turn) without
    // blocking on the still-running first generation.
    const settle = async (): Promise<void> => { const target = last; last = undefined; if (target) await target; };
    return { pipeline, handler, provider, calls, sent, acks, traces, events, startedFlag: () => firstStartedFlag, releaseFirst: () => { releaseFirst?.(); }, settle };
  }

  it('aborts the caller\'s in-flight generation and delivers nothing', async () => {
    const h = harness();
    const real = message({ id: 'first-msg', content: 'first', mentionsBot: true });
    const first = h.pipeline.handle(real);
    await vi.waitFor(() => expect(h.startedFlag()).toBe(true));
    h.events.emit('chat:trace', { botId: 'main', traceId: 't', messageId: 'first-msg', channelId: 'c', userId: 'ua', event: { at: 0, stage: 'model_started' } });

    // The gateway intercepts the /stop text and hands the real message over.
    await h.handler.handle(message({ id: 'stop-msg', content: '/stop' }));
    expect(h.acks).toEqual(['已停止当前回复。']);
    expect(h.calls).toEqual(['first']);

    // The cancel turn rides interrupt & merge: the in-flight generation is
    // aborted while it is still running. The turn itself is queued behind the
    // same session, so it only resolves after the release below.
    await vi.waitFor(() => expect(
      h.traces.list().some((trace) => trace.events.some((event) => event.stage === 'interrupted_previous')),
    ).toBe(true));

    h.releaseFirst();
    await first;
    await h.settle();
    // Superseded answer never ships; the /stop turn writes no memory, no reply.
    expect(h.sent).toEqual([]);
    expect(h.calls).toEqual(['first']);
    expect(h.traces.list().some((trace) => trace.events.some((event) => event.stage === 'aborted'))).toBe(true);
  });

  it('answers with "nothing running" and makes no model call when idle', async () => {
    const h = harness();
    await h.handler.handle(message({ content: '/stop' }));
    await h.settle();
    expect(h.calls).toEqual([]);
    expect(h.sent).toEqual([]);
    expect(h.acks).toEqual(['当前没有正在生成的回复。']);
  });

  it('never cancels another user\'s generation under per-user sessions', async () => {
    const h = harness();
    const first = h.pipeline.handle(message({ id: 'first-msg', content: 'first', mentionsBot: true, author: { id: 'ua', username: 'a', bot: false } }));
    await vi.waitFor(() => expect(h.startedFlag()).toBe(true));
    h.events.emit('chat:trace', { botId: 'main', traceId: 't', messageId: 'first-msg', channelId: 'c', userId: 'ua', event: { at: 0, stage: 'model_started' } });

    // A different user sends /stop: their cancel turn keys to their own
    // session (user scope), so the abort does not fire for user A's turn.
    await h.handler.handle(message({ id: 'stop-b', content: '/stop', author: { id: 'ub', username: 'b', bot: false } }));
    await h.settle();
    expect(h.calls).toEqual(['first']);
    expect(h.acks).toEqual(['当前没有正在生成的回复。']);
    expect(h.traces.list().some((trace) => trace.events.some((event) => event.stage === 'interrupted_previous'))).toBe(false);

    h.releaseFirst();
    await first;
    await h.settle();
    expect(h.sent).toEqual(['reply:first']);
  });
});
