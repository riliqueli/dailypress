# AGENTS.md — Contributor & Coding Agent Guide for DailyPress

## Project Overview

DailyPress is a self-hosted TypeScript monorepo running on **Cloudflare Workers + D1 + SQLite Durable Objects** (`apps/worker`), paired with a React 19 editorial PWA (`apps/web`), a byte-preserving desktop Obsidian writeback plugin (`apps/obsidian-plugin`), shared contract/parser packages (`packages/contract`, `packages/parser`), and optional Python companion sync CLIs (`tools/`).

## Verification Commands

Run these before finishing any code change:

```bash
npm run typecheck
npm run build
npm run test:all
python -m unittest discover -s tools/kindle_sync -p "test_*.py" -v
python -m unittest discover -s tools/auto_sync -p "test_*.py" -v
```

## Key Invariants

1. **Zero Personal Config / Secrets in Git**: `wrangler.jsonc` must only contain template placeholders (`REPLACE_WITH_YOUR_D1_DATABASE_ID`, `your-github-username/your-obsidian-vault`, `https://your-dailypress.workers.dev`). Real secrets belong in `.dev.vars` (gitignored) or `wrangler secret put`.
2. **Hermetic Tests**: All Node, Miniflare, and Python tests must run offline using synthetic fixtures and `os.tmpdir()`, never machine-specific paths or personal vaults.
3. **Byte-Exact Writeback**: `applyManagedPatch` (`packages/contract/src/managedBlock.ts`) and `apps/obsidian-plugin/src/main.ts` must preserve exact bytes (BOM, LF/CRLF, mixed EOL, EOF newline) and reject symlinks, path traversal, or mismatched `expectedRepoId`/`expectedRepoRef`.
4. **Scoped Credentials**: Never relax scope separation (`user_session` vs `agent_writeback` vs `agent_kindle`) or CSRF origin checks in `apps/worker/src/index.ts`.
