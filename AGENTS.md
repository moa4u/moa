# moa Agent Notes

moa is a TypeScript ESM, Node.js >= 22.12 Discord AI runtime. It has no application framework.

This file wins over any other instruction file in the repository when they disagree. `docs/` describes what the system is; this file describes how to change it safely.

## Commands

- `npm run dev` runs `src/index.ts` with `tsx watch`.
- `npm start` runs `app.js`, which loads compiled `dist/`; run `npm run build` after source changes or `npm start` will run stale code.
- `npm run typecheck` checks only `src/**/*.ts` and `scripts/setup.ts`.
- `npm run dashboard:dev` starts the self-developed Vue dashboard dev server (Vite port 5174, `/api` proxied to the backend on 3210); `npm run dashboard:typecheck` type-checks it; `npm run dashboard:build` builds it into `webui/` (served by the backend at `/`, `/dashboard/` is a legacy alias). Design parameters come from AOSP SystemUI; see `docs/SYSTEMUI_DESIGN.md` and `dashboard/README.md`.
- `npm run build` now builds the Node runtime/plugins and the dashboard workspace. The generated dashboard bundle is ignored by Git and is recreated by the build.
- `npm test` runs the backend `src/**/*.test.ts` Vitest suite and the dashboard suite (`dashboard/tests/*.test.mjs`, node --test).
- Pipeline module boundaries are documented in `docs/PIPELINE.md`. Keep `pipeline.ts` as orchestration; put context assembly, bounded tool loops, and reply delivery in their respective modules. Preserve the characterization/integration tests before changing message semantics. Focus a test with `npx vitest run src/path/file.test.ts`.
- `npm run build` runs the broader build config (`src`, `plugins`, `extensions`) and copies plugin manifests; use it to verify plugin/extension TypeScript.
- `npm run scan-secrets` scans tracked files; `npm run scan-secrets -- --history` also scans added lines in git history.
- `npm run preflight` is the offline config, directory-write, and SQLite migration smoke test.
- `npm run setup -- --non-interactive` is idempotent setup; it creates `data/.env.local`, directories, admin token, and SQLite without overwriting an existing env file.
- `npm run acp` starts the ACP v1 stdio server.
- Plugin-specific checks use each plugin's own config, for example `npx vitest run --config plugins/operator/vitest.config.ts` and `npx tsc -p plugins/devtools/tsconfig.json`.
- The normal verification order is `npm run typecheck`, focused tests, `npm test`, `npm run scan-secrets`, `npm run preflight`, then `npm run build` when plugins/extensions changed.

## Test and Runtime Gotchas

- `vitest.setup.ts` gives every test file a throwaway `MOHO_ROOT`; preserve this isolation. Tests needing state must pass explicit `stateRoot`/`rootDir` rather than writing the repository's `data/`.
- Test timeout is 15 seconds. Do not use Jest flags such as `--runInBand`; Vitest does not support them.
- There is no lint or formatter configured. Do not add one; match surrounding style.
- Relative ESM imports must include `.js` even when the source file is `.ts`.
- `npm run typecheck` excludes `plugins/`, `extensions/`, and most scripts; use `npm run build` or the relevant plugin config for those paths.
- Hot reload is already in-process through `data/config`; do not add another watcher or `pm2 --watch`.
- Build is the expensive step (minutes, ~250 MB of worktree). A small dashboard or copy change needs `dashboard:typecheck` + the focused test only; reserve `npm run build` for shipping and for plugin/extension TypeScript checks. When the operator says not to build on a machine, do not build there — typecheck and tests are the local gate, the deploy side builds.
- A 502 on the webchat SSE stream is usually a buffering proxy cutting an idle response, not an app error: runs are resumable server-side and `subscribeRun` emits a 15s keepalive frame. Check the app log for real errors before touching the transport.

## Architecture Boundaries

- `discord.js` belongs only under `src/discord/`. Platform-neutral contracts live under `src/platform/`; Runtime and registries must import `Gateway` from `src/platform/types.ts`, not from the legacy Discord path.
- `src/platform/index.ts` is the gateway composition root. It resolves built-ins and extension adapters from the Runtime-injected gateway registry; `src/discord/index.ts` remains a backward-compatible export surface.
- `src/platform/guild.ts` contains optional workspace/guild management contracts. A platform that does not support these capabilities must omit the optional methods instead of faking them.
- There are four extension registries: providers, gateways, storages, and memories. Unknown configured names degrade to safe built-ins; preserve this behavior instead of throwing on typos.
- `extensions/*.ts` auto-loads an exported `register`; `plugins/<id>/` loads through `plugin.json` and is reaped on unload. A new pipeline stage or event kind still requires a core `src/` change.
- `SessionManager` is the live model context. `ContextArchiver` is audit/archive storage and never feeds the model. Persisted sessions are record version 1 or 2; newer records are read-only/future data.
- Message processing is serialized per session. Direct DM/@/reply handling has higher priority than ordinary group participation; keep peer-bot privilege restricted to configured `discord.peerBots`.
- `MemoryStorage` is a test fixture, not a production storage driver. SQLite is the only built-in persistent driver.
- World/Device/Affinity state is persisted through the shared SQLite database. World/Device reads bypass process-local caches; writes use SQLite compare-and-set, retry internal transitions, and reject stale snapshots for explicit save(). Legacy JSON files are read-only migration inputs. `VersionedJsonStore` is a compatibility utility, not a production persistence path. Never add new JSON persistence. See `docs/FEATURE_MATRIX.md` and `REMAINING_WORK.md`.
- Expression Memory and Talk Governor are opt-in foundations. Expression Memory is separate from semantic exchange memory; Talk Governor is default-off and must not block direct summons.
- MCP is default-off. Model-initiated MCP calls use the fixed low-privilege `viewer` role and must pass MCP permission/audit checks. Operator and admin APIs are separate privilege planes.
- Two prompt planes stay separate: the bot's bound persona (`personaId` → `data/characters/<id>.md|.txt`, resolved by `ConfigLoader`) and per-conversation overrides (`conversation_meta.persona_id`, resolved through `ConfigLoader.resolvePersonaPrompt` and passed to the pipeline as `personaOverride`). A conversation override never mutates the bot binding, and each persona id fences its own session (`#p:<id>`) so personas never share history or memory.
- Session identity is computed in one place (`effectiveSessionChannelId` + the persona fence). Do not re-derive channel/session ids in modules or tools, and never persist a locally invented id as if it were canonical.

## Data and Secrets

- Mutable runtime state belongs under `data/`: `data/config/`, `data/.env*`, prompts, SQLite, logs, caches, and generated state.
- Config precedence is schema defaults, provider files, global config, bot config, then environment variables; objects deep-merge, arrays/scalars replace.
- Secrets come only from environment (`data/.env`, `data/.env.local`, or process env). Never put keys in YAML, comments, logs, tests, or committed examples; use `${ENV_NAME}` placeholders where supported.
- `MOHO_COMPILED=1` makes runtime plugin/extension loading use `dist/` instead of source.
- Some `data/` files are tracked templates, not user state: `data/prompts/*.txt` (synced from `CarefreeSongs712/vc-character-prompt`, currently `2dac578` — update the pin in `docs/PROMPT_PROVENANCE.md` when syncing) and the seed templates listed in `src/core/data-dir.ts` `SEED_FILES`. Never add a private overlay, `.env`, database, or note to those paths.
- Append-only archives and mutable working memory are different things. `ContextArchiver` and `chat_log` are append-only audit/recall surfaces; session state is mutable. Do not feed an archive where the model expects live context, and do not write derived context back into append-only rows.

## Deployment Environments

Maritime (mtm.sh) is the live deployment and the source of every past surprise. Assume all of the following.

- **Container images have no `.git` tree.** `npm run update` and `git`-based tooling are refused inside the image; the platform's Redeploy is the default update path. The opt-in exception is `MOA_GIT_WATCH=1` + `MOA_UPSTREAM`: the entrypoint clones the repo onto the persistent volume (`/data/app-repo`), builds it, and runs the container supervisor (app child + git-watch loop). That mode needs `git` and a build toolchain **installed in the Dockerfile** — the runtime stage installs them unconditionally so the mode stays a pure env opt-in. Do not advertise auto-update on an image that lacks them.
- **`/data` is the persistent volume; everything else is ephemeral.** State is `MOHO_DATA_DIR=/data/mohobot-data`; `HOME=/data` is the platform signal that enables Maritime detection (bind `0.0.0.0:18789`, assert `MOHO_PLATFORM=maritime`). TMPDIR lives under `/data/tmp`. Anything written outside `/data` is gone on the next container.
- **`PORT` is not reliably injected.** A GitHub-source deploy was measured with no `PORT` at all, which left the app on loopback:3210 behind the forwarder. `HOME=/data` detection is the fallback that keeps a zero-env deploy reachable; never hardcode a port in code, resolve it through the entrypoint semantics.
- **First-run setup is the only account path, and there is no token to read.** `MOHO_ADMIN_TOKEN` is generated into `<DATA_DIR>/.env.local` and never printed; on Maritime there is no shell, so the operator creates the admin account in the dashboard while the URL is Private. For scripted access afterwards use `POST /api/v1/auth/login` with that account and send the returned bearer token. Write flows additionally need a confirmation nonce from `POST /api/confirmations` (`{method, path, body}` → `x-admin-confirmation`).
- **The platform proxy buffers and times out.** SSE needs keepalives; a 502 mid-stream means "proxy cut it", not "the app crashed". Health is `GET /health` (public, side-effect free); authenticated readiness is `/readyz`.
- **Prefer the API over the dashboard for bulk work.** Importing personas, registering bots, editing MCP servers, and toggling flags are all v1 endpoints with dry-run/confirmation support; clicking through the UI is the slow, error-prone path. Batch operations belong in a script against `/api/v1/*`, with a dry run first.
- **AstrBot is pinned at 4.28.** moa no longer tracks upstream AstrBot versions; `docs/ASTRBOT_PARITY.md` is a historical record of the 4.28 parity batch. Do not port new AstrBot features or chase its API changes without an explicit request.
- **Python plugins are not supported.** The runtime has no Python consumer for plugins and `POST /api/v1/pip/install` always refuses; plugin dependencies go through npm. Do not design features that assume a Python worker.

## Verification and Completion

- Size tests to risk, not to a quota: a bug fix gets one regression test, a feature up to three behavioural tests, a refactor at most one characterization test. Permission/authorization, concurrency, storage schema and migrations, protocol parsing, and shared interfaces are exempt — cover the named failure modes there.
- Skip tests for copy, labels, styling, and pure config; prove those with a focused check. Never commit exhaustive enumeration, mock-heavy tests asserting implementation details, or tests that need real keys.
- Never weaken or delete an existing test to make a change pass. Changing a test for an intentional behaviour change is fine — say so explicitly in the report.
- Report the commands you actually ran, with exit codes and the real numbers. A dated test count from history never substitutes for a current run, and "missing dependency" is not a pass.
- Prefer the smallest honest check over a green-looking one. If something is unverified (a UI path with no browser, a platform flow with no shell), say which part is unverified rather than implying it was exercised.

## Working Conventions

- Commit identity is `carefreesongs712 <carefreesongs@163.com>`, unsigned (the repository's local git config already does this). Never attribute a commit to anyone else and never pass `-c user.name`/`--author`.
- Commit subjects use conventional-commit form (`feat:`, `fix:`, `docs:`, `chore:`), written in English; bodies state shipped behaviour and the verification numbers. Code comments follow the file they are in (older modules are English, newer ones often Chinese) — match the surrounding file rather than rewriting it. Log messages are English. Do not commit scratch files, backups, or local reports.
- Imports: node builtins first, then third-party, then local; local imports are relative with the explicit `.js` extension. Keep the existing grouping inside a file rather than re-sorting it for its own sake.
- Do not add a fallback that hides a real failure. Fix the cause or surface the error; a swallowed exception that lets a wrong persona, empty context, or stale config through is worse than a visible failure. Existing degradation paths (unknown registry names, unreadable persona file) are deliberate and documented — do not add new silent ones.
- Do not extract a helper for a single call site, and do not add config switches or compatibility layers speculatively. Reuse beats derivation: read the existing endpoint/loader/store before writing a parallel one.
- Keep the main chain order intact when touching the pipeline: archive/append the user turn → gates (ban, rate limit, social/talk governor) → context assembly → model call → reply filtering → delivery. Moving a step is a semantics change and needs its characterization test updated in the same commit.
- When a change spans code and docs that describe it (`docs/ADMIN_API.md`, `docs/MCP.md`, `docs/PIPELINE.md`, `README.md`, `docs/FEATURE_MATRIX.md`), update both in the same change.
- Plugins live in their own directory with their own `plugin.json` and tests; do not modify the root `.gitignore` to accommodate one, and ask before changing core `src/` for a plugin's sake.

## Safe Operations

- Admin WebUI binds to `127.0.0.1:3210` and requires `MOHO_ADMIN_TOKEN` plus persistent storage.
- Write operations in the admin/control plane require RBAC and, for dangerous/reversible actions, confirmation and audit. Do not expose arbitrary shell, callbacks, Discord targets, or admin principals to model tools.
- Admin API module boundaries are documented in `docs/ADMIN_API.md`. Keep HTTP/auth/policy/nonce/audit in `server.ts` and endpoint behavior in `api-routes/*.ts`; handlers must not bypass the shared authorization chain.
- Do not reset, checkout, or discard user changes. Do not edit runtime `data/` or rotate credentials unless explicitly requested. Never run `git reset --hard`, `git checkout --`, or `git clean` on a tree you did not create.
- Only `main` is production. Pushing, deploying, restarting production, database migrations, and data restores each need explicit authorization for that action; a dirty tree, a diverged branch, or a service that does not match the deployment notes is a stop-and-report, never a forced push or reset.
- Production updates use the repository's guarded flow: `npm run check-update`, then authorized `npm run update`; it performs ff-only update, SQLite backup, setup, preflight, typecheck, test, and build. Do not start a second production process outside the managed service.
- Prefer a backup before anything that rewrites state: `git diff > backup.patch` for uncommitted work, a SQLite copy before a migration, the volume snapshot before a deploy.

## References

- `README.md`: setup, configuration, deployment, and user-facing capabilities.
- `docs/ARCHITECTURE.md`: persona/control planes, storage boundaries, model pipeline, and trust model.
- `REMAINING_WORK.md`: current roadmap and explicit technical debt.
- `docs/REVERSE_AUDIT_2026-10-18.md`: code-derived feature inventory, incomplete integrations, and risks.
- `docs/EXTENDING.md`: extension contracts and credential gates.
- `docs/AUDIT.md`: verified risks, security decisions, and historical findings.
- `docs/PROMPT_PROVENANCE.md`: prompt file origins and the distribution gate for the virtual-singer personas.
- `docs/DEPLOY.md`: local pm2, Docker, Maritime, and the git-watch modes.
