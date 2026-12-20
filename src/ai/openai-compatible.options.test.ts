import { describe, expect, it } from 'vitest';

import { AIConfigSchema, type AIConfig } from '../config/schema.js';
import { createNullLogger } from '../core/logger.js';
import type { ChatMessage } from '../core/types.js';
import { OpenAICompatibleProvider } from './openai-compatible.js';

const logger = createNullLogger();
const messages: ChatMessage[] = [
  { role: 'system', content: 'you are a test bot' },
  { role: 'user', content: 'ping' },
];

function cfg(overrides: Partial<AIConfig> = {}): AIConfig {
  return AIConfigSchema.parse({
    baseUrl: 'https://api.example.test/v1',
    apiKey: 'test-key-123456',
    model: 'test-model',
    retryBaseDelayMs: 1,
    timeoutMs: 5000,
    retries: 0,
    ...overrides,
  });
}

/** Captures the parsed request body of the single chat() call. */
async function captureBody(cfgOverrides: Partial<AIConfig> = {}): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> = {};
  const fetchImpl = (async (_url: unknown, init: unknown) => {
    body = JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        model: 'test-model',
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof fetch;
  const provider = new OpenAICompatibleProvider(cfg(cfgOverrides), { logger, fetchImpl });
  await provider.chat(messages);
  return body;
}

describe('OpenAICompatibleProvider ai.options passthrough', () => {
  it('carries frequency_penalty and presence_penalty from ai.options into the provider payload', async () => {
    const body = await captureBody({ options: { frequency_penalty: 0.7, presence_penalty: 0.3 } });
    expect(body.frequency_penalty).toBe(0.7);
    expect(body.presence_penalty).toBe(0.3);
    expect(body.model).toBe('test-model');
    expect(body.messages).toEqual([
      { role: 'system', content: 'you are a test bot' },
      { role: 'user', content: 'ping' },
    ]);
  });

  it('keeps core keys authoritative when an option collides with them', async () => {
    const body = await captureBody({ options: { model: 'hijack-model', messages: [], stream: true } });
    expect(body.model).toBe('test-model');
    expect((body.messages as unknown[]).length).toBe(messages.length);
    expect(body.stream).toBe(false);
  });

  it('sends no penalty keys by default', async () => {
    const body = await captureBody();
    expect(body).not.toHaveProperty('frequency_penalty');
    expect(body).not.toHaveProperty('presence_penalty');
  });
});
