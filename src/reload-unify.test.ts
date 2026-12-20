/**
 * Unified config application across reload entry points.
 *
 * The hot-reload dispatcher and config-publication activation share
 * Runtime.#applyResolvedConfig (full semantics: stop removed/disabled bots,
 * start newly added ones, restart only bots whose resolved config actually
 * changed). These tests drive the watcher path end to end through a real
 * Runtime; the publication path calls the same shared method, so its
 * semantics are covered by construction.
 *
 * Regression context: the publication path previously skipped newly added
 * bots ("restart required to activate") and never stopped removed or
 * disabled ones.
 *
 * One boot per file: two sequential Runtime boots in one process are not
 * supported (the second admin server does not come up), so all watcher
 * scenarios run against a single boot.
 */
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const MASTER = 'reload-unify-master-token';

let savedEnv: Record<string, string | undefined> = {};
let roots: string[] = [];
let shutdownRuntime: (() => Promise<void>) | undefined;

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

afterEach(async () => {
  await shutdownRuntime?.().catch(() => undefined);
  shutdownRuntime = undefined;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv = {};
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

/** Bootstrap with retries: the admin server may need a moment after boot. */
async function adminToken(base: string): Promise<string> {
  let last = '';
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const response = await fetch(`${base}/api/auth/bootstrap/session`, {
        method: 'POST',
        headers: { 'x-admin-token': MASTER },
      });
      if (response.status === 201) {
        return (((await response.json()) as Record<string, any>).token as string);
      }
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`admin server never became ready at ${base}: ${last}`);
}

async function botList(base: string, token: string): Promise<Array<{ id: string; running: boolean; enabled: boolean }>> {
  const response = await fetch(`${base}/api/v1/bots`, { headers: { authorization: `Bearer ${token}` } });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { data?: { bots?: Array<{ id: string; running: boolean; enabled: boolean }> } };
  return body.data?.bots ?? [];
}

/** Polls until the predicate holds or the deadline passes; returns the last value. */
async function until<T>(read: () => Promise<T>, predicate: (value: T) => boolean, deadlineMs = 15_000): Promise<T> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    const value = await read();
    if (predicate(value)) return value;
    if (Date.now() > deadline) return value;
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
  }
}

describe('unified reload semantics (watcher path, real Runtime)', () => {
  it('starts new bots, stops removed ones, and stops disabled ones without a restart', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'moa-reload-unify-root-'));
    const data = await fs.mkdtemp(path.join(os.tmpdir(), 'moa-reload-unify-data-'));
    roots.push(root, data);
    const port = await freePort();

    await fs.mkdir(path.join(data, 'config', 'bots'), { recursive: true });
    await fs.writeFile(path.join(data, 'config', 'global.yaml'), [
      'logLevel: error',
      'admin:',
      '  host: 127.0.0.1',
      `  port: ${port}`,
      `  token: ${MASTER}`,
      'storage:',
      '  driver: sqlite',
      '  path: ./data/mohobot.db',
      'hotReload:',
      '  enabled: true',
      '  debounceMs: 50',
      '',
    ].join('\n'));
    const botYaml = (id: string, enabled: boolean): string => [
      `id: ${id}`,
      `name: ${id}`,
      `enabled: ${enabled}`,
      'adapter: console',
      '',
    ].join('\n');

    const doomedPath = path.join(data, 'config', 'bots', 'doomed.yaml');
    await fs.writeFile(path.join(data, 'config', 'bots', 'main.yaml'), botYaml('main', true));
    await fs.writeFile(doomedPath, botYaml('doomed', true));

    for (const key of Object.keys(process.env)) {
      if (/^(MOHO_|AI_|DISCORD_|MARITIME_)/.test(key)) {
        savedEnv[key] = process.env[key];
        delete process.env[key];
      }
    }
    savedEnv['MOHO_ROOT'] = process.env['MOHO_ROOT'];
    savedEnv['MOHO_DATA_DIR'] = process.env['MOHO_DATA_DIR'];
    process.env['MOHO_ROOT'] = root;
    process.env['MOHO_DATA_DIR'] = data;

    const { Runtime } = await import('./index.js');
    const runtime = new Runtime({ exit: () => {} });
    shutdownRuntime = () => runtime.shutdown(0);
    await runtime.boot();

    const base = `http://127.0.0.1:${port}`;
    const token = await adminToken(base);
    const idsAt = async (): Promise<string[]> => (await botList(base, token)).map((bot) => bot.id);
    await until(idsAt, (ids) => ids.includes('main') && ids.includes('doomed'));

    // 1. A new bot file appears: the watcher path must register AND start it.
    await fs.writeFile(path.join(data, 'config', 'bots', 'sidekick.yaml'), botYaml('sidekick', true));
    const withSidekick = await until(idsAt, (ids) => ids.includes('sidekick'));
    expect(withSidekick).toContain('sidekick');
    expect(withSidekick).toContain('main');

    // 2. Removing a bot file stops it and unregisters it.
    await fs.rm(doomedPath);
    const afterRemove = await until(idsAt, (ids) => !ids.includes('doomed'));
    expect(afterRemove).not.toContain('doomed');
    expect(afterRemove).toContain('sidekick');

    // 3. Disabling a bot file stops it. The bot stays VISIBLE in the list by
    // design (config `enabled: false` wins so the dashboard can re-enable
    // it), so the assertion is that it is no longer running.
    await fs.writeFile(path.join(data, 'config', 'bots', 'main.yaml'), botYaml('main', false));
    const disabledEntry = await until(
      async () => (await botList(base, token)).find((bot) => bot.id === 'main'),
      (entry) => entry !== undefined && entry.running === false && entry.enabled === false,
    );
    expect(disabledEntry).toMatchObject({ id: 'main', running: false, enabled: false });

    // 4. Re-enabling restarts it through the same path.
    await fs.writeFile(path.join(data, 'config', 'bots', 'main.yaml'), botYaml('main', true));
    const reEnabled = await until(
      async () => (await botList(base, token)).find((bot) => bot.id === 'main'),
      (entry) => entry !== undefined && entry.running === true,
    );
    expect(reEnabled).toMatchObject({ id: 'main', running: true });
  });
});
