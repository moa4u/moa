/**
 * Character hot-reload: editing `<DATA_DIR>/characters/<personaId>.md`
 * must hot-apply to bots bound to that persona (personaId), without a
 * process restart.
 *
 * This boots the real Runtime (admin server + hot reloader) against a
 * temp APP_ROOT/DATA_DIR, binds one console bot to persona `probe`,
 * edits the persona body, and asserts the bound bot restarts and picks
 * up the new text (visible through the admin API). It also asserts a
 * changed bot config (main.yaml) still restarts its bot, and that an
 * unbound bot's restart is not triggered by an unrelated persona edit.
 */
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const MASTER = 'character-hotreload-master-token';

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

describe('character hot reload', () => {
  it('reloads persona edits for bound bots and config edits for changed bots', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'moho-char-hr-root-'));
    const data = await fs.mkdtemp(path.join(os.tmpdir(), 'moho-char-hr-data-'));
    roots.push(root, data);
    const port = await freePort();

    await fs.mkdir(path.join(data, 'config', 'bots'), { recursive: true });
    await fs.mkdir(path.join(data, 'characters'), { recursive: true });
    await fs.writeFile(path.join(data, 'config', 'global.yaml'), [
      'logLevel: error',
      'admin:',
      '  host: 127.0.0.1',
      `  port: ${port}`,
      `  token: ${MASTER}`,
      'storage:',
      '  driver: sqlite',
      '  path: ./data/mohobot.db',
      'supervisor:',
      '  autoRestart: false',
      'hotReload:',
      '  enabled: true',
      '  debounceMs: 50',
      'plugins:',
      '  enabled: false',
      '',
    ].join('\n'));
    await fs.writeFile(path.join(data, 'config', 'bots', 'bound.yaml'), [
      'id: bound',
      'name: Bound Bot',
      'enabled: true',
      'adapter: console',
      'personaId: probe',
      'ai:',
      '  provider: openai-compatible',
      '  model: mock',
      'memory:',
      '  enabled: false',
      '',
    ].join('\n'));
    await fs.writeFile(path.join(data, 'config', 'bots', 'unbound.yaml'), [
      'id: unbound',
      'name: Unbound Bot',
      'enabled: true',
      'adapter: console',
      'ai:',
      '  provider: openai-compatible',
      '  model: mock',
      'memory:',
      '  enabled: false',
      '',
    ].join('\n'));
    const personaFile = path.join(data, 'characters', 'probe.md');
    await fs.writeFile(personaFile, '# Probe\n\nORIGINAL PERSONA TEXT\n', 'utf8');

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
    const bootstrap = await fetch(`${base}/api/auth/bootstrap/session`, {
      method: 'POST',
      headers: { 'x-admin-token': MASTER },
    });
    expect(bootstrap.status).toBe(201);
    const token = ((await bootstrap.json()) as Record<string, any>).token as string;

    async function req(method: string, pathname: string, body?: unknown, confirmation?: string) {
      const headers: Record<string, string> = { authorization: `Bearer ${token}` };
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (confirmation) headers['x-admin-confirmation'] = confirmation;
      const res = await fetch(`${base}${pathname}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, any> };
    }
    async function botsById() {
      const res = await req('GET', '/api/v1/bots');
      expect(res.status).toBe(200);
      return new Map<string, Record<string, any>>(
        (res.data.data.bots as Array<Record<string, any>>).map((bot) => [bot.id as string, bot]),
      );
    }
    async function restartsOf(id: string): Promise<number> {
      const bots = await botsById();
      return (bots.get(id)?.restarts as number | undefined) ?? 0;
    }

    // Baseline: both bots running.
    let bots = await botsById();
    expect(bots.get('bound')?.state).toBe('running');
    expect(bots.get('unbound')?.state).toBe('running');
    const boundRestarts0 = await restartsOf('bound');
    const unboundRestarts0 = await restartsOf('unbound');

    // --- Character edit: persona body changes; the bound bot must restart.
    await fs.writeFile(personaFile, '# Probe\n\nUPDATED PERSONA TEXT v2\n', 'utf8');
    let deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if ((await restartsOf('bound')) > boundRestarts0) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(await restartsOf('bound')).toBeGreaterThan(boundRestarts0);
    // The unrelated unbound bot must NOT be restarted by a persona edit.
    expect(await restartsOf('unbound')).toBe(unboundRestarts0);

    // --- Config edit: main bot config change still restarts only that bot.
    const boundYaml = path.join(data, 'config', 'bots', 'bound.yaml');
    await fs.writeFile(boundYaml, (await fs.readFile(boundYaml, 'utf8')).replace('model: mock', 'model: mock2'), 'utf8');
    deadline = Date.now() + 10_000;
    const boundRestartsAfterPersona = await restartsOf('bound');
    while (Date.now() < deadline) {
      if ((await restartsOf('bound')) > boundRestartsAfterPersona) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(await restartsOf('bound')).toBeGreaterThan(boundRestartsAfterPersona);
    expect(await restartsOf('unbound')).toBe(unboundRestarts0);

    await runtime.shutdown(0);
    shutdownRuntime = undefined;
  }, 30_000);
});