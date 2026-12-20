/**
 * PM2 process definition for moa (resident Discord gateway).
 *
 * Paths are derived, never hardcoded to one machine: APP_ROOT is this
 * file's own directory (`__dirname`), so `pm2 start ecosystem.config.cjs`
 * works from any checkout location. Set MOHO_ROOT in the process env at
 * `pm2 start` time to point at a different tree (relative values resolve
 * against this file's directory, absolute values win as-is).
 *
 * Design notes:
 *  - script points straight at tsx's ESM CLI entry (node_modules/tsx/dist/cli.mjs)
 *    and passes src/index.ts as an argument. node runs .mjs natively, so there is
 *    no "unknown file extension" / shebang guessing involved.
 *  - watch is DISABLED on purpose. moa ships its own HotReloader
 *    (data/config/global.yaml -> hotReload, paths: data/config + plugins, debounceMs: 300).
 *    Letting pm2 also watch would kill/respawn the process on every edit and drop
 *    the Discord gateway connection. pm2 here is only an OS-level process guard.
 *  - autorestart stays ON: it is complementary to the in-process Supervisor.
 *    Supervisor handles bot-level faults, pm2 handles a real process death.
 *  - instances: 1 / fork mode: a Discord gateway must never be clustered.
 *  - .env is read by the app's own ConfigLoader (rootDir/data/.env + rootDir/.env), so DISCORD_TOKEN
 *    and KILO_API_KEY are NOT duplicated here.
 *  - MOHO_ROOT pins the project root absolutely so config discovery never depends
 *    on the pm2 daemon's cwd (which can differ from this app's cwd after a daemon
 *    restart and would otherwise break bot config loading).
 *  - MOHO_DATA_DIR (process env at `pm2 start` time, e.g.
 *    `MOHO_DATA_DIR=/srv/moa-data pm2 start ecosystem.config.cjs`) moves all
 *    mutable state - including the pm2 log files below - onto that volume
 *    (`<DATA_DIR>/logs/`). Relative values resolve against APP_ROOT, mirroring
 *    resolveDataDir in src/core/data-dir.ts. Unset (or pointing at the in-tree
 *    `<APP_ROOT>/data`) keeps the historical layout (`<APP_ROOT>/data` state,
 *    `<APP_ROOT>/logs` pm2 logs), mirroring resolveLogsDir. It must be a process
 *    env var: the app resolves DATA_DIR before reading any .env file, so putting
 *    it in data/.env.local has no effect.
 */
const path = require('node:path');

const APP_ROOT = path.resolve(__dirname, (process.env.MOHO_ROOT || '').trim() || '.');
const MOHO_DATA_DIR = (process.env.MOHO_DATA_DIR || '').trim() || undefined;
const DATA_DIR = MOHO_DATA_DIR ? path.resolve(APP_ROOT, MOHO_DATA_DIR) : path.join(APP_ROOT, 'data');
const LOG_DIR = DATA_DIR === path.join(APP_ROOT, 'data') ? path.join(APP_ROOT, 'logs') : path.join(DATA_DIR, 'logs');

module.exports = {
  apps: [
    {
      name: 'moa',
      cwd: APP_ROOT,
      script: path.join(APP_ROOT, 'node_modules/tsx/dist/cli.mjs'),
      args: 'src/index.ts',
      interpreter: 'node',
      exec_mode: 'fork',
      instances: 1,

      // Framework owns hot reload; pm2 must not fight it.
      watch: false,
      ignore_watch: ['node_modules', 'data', 'logs', '.git'],

      // OS-level crash guard.
      autorestart: true,
      max_restarts: 20,
      min_uptime: '20s',
      restart_delay: 3000,
      exp_backoff_restart_delay: 1000,

      // Graceful shutdown: global.yaml shutdownTimeoutMs is 10000.
      kill_timeout: 15000,
      listen_timeout: 30000,

      env: {
        MOHO_ADAPTER: 'discord',
        MOHO_ROOT: APP_ROOT,
        ...(MOHO_DATA_DIR ? { MOHO_DATA_DIR } : {}),
      },

      time: true,
      merge_logs: true,
      out_file: `${LOG_DIR}/moa-out.log`,
      error_file: `${LOG_DIR}/moa-err.log`,
    },
    // Optional GitHub auto-update watcher (src/git-watch.ts). Off unless
    // MOA_GIT_WATCH=1 is set at `pm2 start` time: it fetches, verifies the new
    // commit in a temp worktree and only then merges + restarts `moa`. Set
    // MOA_GIT_WATCH_APPLY=1 to let a verified commit go live; without it the
    // watcher verifies and records the result but never touches the running
    // process. MOA_GIT_WATCH_RESTART overrides the restart argv (JSON).
    ...(process.env.MOA_GIT_WATCH === '1'
      ? [{
          name: 'moa-git-watch',
          cwd: APP_ROOT,
          script: path.join(APP_ROOT, 'node_modules/tsx/dist/cli.mjs'),
          args: `scripts/git-watch.ts --root ${APP_ROOT}`,
          interpreter: 'node',
          exec_mode: 'fork',
          instances: 1,
          watch: false,
          autorestart: true,
          max_restarts: 20,
          min_uptime: '20s',
          restart_delay: 5000,
          kill_timeout: 20000,
          env: {
            MOHO_ROOT: APP_ROOT,
            ...(MOHO_DATA_DIR ? { MOHO_DATA_DIR } : {}),
            ...(process.env.MOA_GIT_WATCH_APPLY ? { MOA_GIT_WATCH_APPLY: process.env.MOA_GIT_WATCH_APPLY } : {}),
            MOA_GIT_WATCH_RESTART: process.env.MOA_GIT_WATCH_RESTART || '["pm2","restart","moa"]',
            ...(process.env.MOA_GIT_WATCH_INTERVAL ? { MOA_GIT_WATCH_INTERVAL: process.env.MOA_GIT_WATCH_INTERVAL } : {}),
            ...(process.env.MOA_GIT_WATCH_HEALTH_URL ? { MOA_GIT_WATCH_HEALTH_URL: process.env.MOA_GIT_WATCH_HEALTH_URL } : {}),
          },
          time: true,
          merge_logs: true,
          out_file: `${LOG_DIR}/git-watch-out.log`,
          error_file: `${LOG_DIR}/git-watch-err.log`,
        }]
      : []),
  ],
};
