/**
 * Chat-side /stop request cancel (channel-scoped, caller's own turn).
 *
 * The pipeline's only cancellation mechanism is "interrupt & merge": a newer
 * direct summon in the same session aborts the in-flight generation, and the
 * aborted turn is dropped silently (no reply, no memory write). MessagePipeline
 * exposes no per-channel cancel API, so this feature REUSES that path instead
 * of inventing one: the gateway intercepts the exact text `/stop`, never
 * forwards it as chat, and emits a mention-only, empty-content turn for the
 * same channel. The pipeline aborts the channel's in-flight generation through
 * its own interrupt path, then resolves the empty turn as a plain skip - no
 * model call, no session write, no reply.
 *
 * Safety rails:
 *  - exact `/stop` only (trimmed, case-insensitive), human authors only;
 *  - the synthetic turn keeps the caller's author and channel, so it can only
 *    touch the session key the caller already shares (never another channel,
 *    never admin command machinery, never another user's user-scoped session);
 *  - when nothing is generating the synthetic turn is still skipped, just with
 *    an honest "nothing running" acknowledgement.
 */

import type { EventBus } from '../core/event.js';
import type { Logger } from '../core/logger.js';
import type { MohoMessage, OutboundMessage } from '../core/types.js';

export const STOP_COMMAND_TEXT = '/stop';

/** Whole-message exact match: trimmed, case-insensitive. */
export function isStopCommand(content: string): boolean {
  return content.trim().toLowerCase() === STOP_COMMAND_TEXT;
}

/**
 * The cancellation request forwarded instead of the /stop text. Empty content
 * guarantees the turn resolves at the pipeline's empty-prompt skip (no model
 * call, no session mutation) while the mention flag drives interrupt & merge.
 */
export function buildStopCancelMessage(real: MohoMessage): MohoMessage {
  return {
    ...real,
    id: `${real.id}-stop`,
    content: '',
    mentionsBot: true,
    replyToId: undefined,
    attachments: [],
  };
}

const ACK_STOPPED = '已停止当前回复。';
const ACK_IDLE = '当前没有正在生成的回复。';

/**
 * Generous staleness bound over model + tool-loop runtimes; a channel believed
 * in flight for longer than this is treated as idle so a missed terminal trace
 * cannot wedge /stop into pretending forever.
 */
export const GENERATION_STALE_MS = 10 * 60_000;

const GENERATION_START_STAGES = new Set(['model_started']);
const GENERATION_END_STAGES = new Set(['delivered', 'delivery_failed', 'delivery_unknown', 'aborted', 'model_failed']);

/**
 * Session-keyed view of "is a reply being generated right now", maintained
 * from chat:trace lifecycle events (metadata only, never text). The key is
 * supplied by StopRequestHandler and mirrors the pipeline's session key
 * (channel, plus the caller under user scope). Best-effort by design: the
 * acknowledgement text is advisory, the abort itself is decided by the
 * pipeline.
 */
export class GenerationTracker {
  readonly #staleMs: number;
  readonly #inFlight = new Map<string, number>();

  constructor(staleMs = GENERATION_STALE_MS) {
    this.#staleMs = Math.max(1, staleMs);
  }

  observe(sessionKey: string, stage: string, now = Date.now()): void {
    if (GENERATION_START_STAGES.has(stage)) {
      this.#inFlight.set(sessionKey, now);
      return;
    }
    if (GENERATION_END_STAGES.has(stage)) this.#inFlight.delete(sessionKey);
  }

  inFlight(sessionKey: string, now = Date.now()): boolean {
    const startedAt = this.#inFlight.get(sessionKey);
    if (startedAt === undefined) return false;
    if (now - startedAt > this.#staleMs) {
      this.#inFlight.delete(sessionKey);
      return false;
    }
    return true;
  }

  reset(): void {
    this.#inFlight.clear();
  }
}

export interface StopRequestDeps {
  botId: string;
  events: EventBus;
  logger: Logger;
  send: (out: OutboundMessage) => Promise<unknown>;
  /**
   * True when sessions are per-user (`session.scope: 'user'`, the schema
   * default): generations and therefore /stop targets are keyed per caller
   * inside a channel. Channel-scoped sessions share one generation per
   * channel, matching the interrupt & merge blast radius of any summon.
   */
  userScopedSessions: boolean;
}

/**
 * Gateway-facing /stop handler: watches this bot's generation traces and
 * turns an intercepted `/stop` into the cancellation turn plus a short
 * acknowledgement. Every failure is contained; message intake never breaks.
 */
export class StopRequestHandler {
  readonly #deps: StopRequestDeps;
  readonly #tracker = new GenerationTracker();
  readonly #unsubscribe: () => void;

  constructor(deps: StopRequestDeps) {
    this.#deps = deps;
    this.#unsubscribe = deps.events.on('chat:trace', ({ botId, channelId, userId, event }) => {
      if (botId !== deps.botId) return;
      this.#tracker.observe(this.#key(channelId, userId), event.stage);
    });
  }

  /** Mirrors the pipeline's session key shape (channel, plus caller under user scope). */
  #key(channelId: string, userId: string): string {
    return this.#deps.userScopedSessions ? `${channelId}:${userId}` : channelId;
  }

  dispose(): void {
    this.#unsubscribe();
    this.#tracker.reset();
  }

  /** Handles an already-recognized /stop message. Never throws. */
  async handle(real: MohoMessage): Promise<void> {
    try {
      const key = this.#key(real.channel.id, real.author.id);
      const inFlight = this.#tracker.inFlight(key);
      this.#deps.logger.info({ channel: real.channel.id, user: real.author.id, inFlight }, '/stop received');
      this.#deps.events.emit('message:create', { message: buildStopCancelMessage(real) });
      try {
        await this.#deps.send({
          channelId: real.channel.id,
          content: inFlight ? ACK_STOPPED : ACK_IDLE,
          suppressMentions: true,
        });
      } catch (error) {
        this.#deps.logger.debug({ err: error, channel: real.channel.id }, '/stop acknowledgement failed');
      }
    } catch (error) {
      this.#deps.logger.warn({ err: error, channel: real.channel.id }, '/stop handling failed');
    }
  }
}
