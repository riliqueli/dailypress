# DailyPress

**Self-hosted editorial daily reader, CJK full-text search engine, spaced-repetition flashcard & highlight reviewer, and byte-preserving Obsidian writeback bridge** built on **Cloudflare Workers + D1 + SQLite Durable Objects**.

[中文文档](./README.zh-CN.md) · [Security Policy](./SECURITY.md) · [Contributing](./CONTRIBUTING.md) · [Agent Guide](./AGENTS.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6.svg)](https://www.typescriptlang.org/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers%20%2B%20D1%20%2B%20DO-f38020.svg)](https://developers.cloudflare.com/workers/)

---

## Highlights

- **Editorial Frontpage & Offline-Capable PWA** — Turns Git-synced Markdown daily columns into a newspaper-style reading experience with KaTeX math, Obsidian callouts, wikilink resolution, backlinks, and browser TTS playback.
- **CJK-Aware FTS5 Search on Cloudflare D1** — Custom Unicode/NFKC normalization and overlapping CJK chunking (`packages/contract` + `packages/parser`) with highlighted match snippets and safe FTS5 query escaping.
- **Spaced Repetition & Unified Daily Review** — Built-in SRS scheduler in SQLite Durable Objects (`ReaderAccountDO`) combining study cards, Obsidian `#flashcards` notes, Kindle `My Clippings.txt`, Readest, and web clipping highlights via least-privilege `agent_kindle` pairing.
- **Byte-Preserving Obsidian Writeback Plugin (`apps/obsidian-plugin`)** — Desktop Windows plugin that leases cloud highlights/annotations via 6-digit device-code pairing (`agent_writeback`), stores its bearer token outside the vault (`localStorage`), verifies repository identity (`expectedRepoId` + `expectedRepoRef`) and exact file-descriptor byte hashes, and patches a managed comment block without altering existing EOLs, UTF-8 BOM, or unrelated lines.
- **Multi-Channel Daily Delivery** — Supports RFC 8291 encrypted Web Push (VAPID P-256), private recurring `.ics` calendar feed (daily 18:30 `Asia/Shanghai` / `10:30 UTC`), and optional email digest notifications via Resend or a Cloudflare `send_email` binding.

---

## Architecture

```mermaid
flowchart LR
  subgraph Repo["GitHub Markdown Vault (main branch)"]
    GH["GitHub Repo + Push Webhook"]
  end

  subgraph Edge["Self-Hosted Cloudflare Edge"]
    Worker["Cloudflare Worker<br/>Static PWA + Auth + API"]
    D1["Cloudflare D1<br/>Editions + Graph + FTS5"]
    DO["ReaderAccountDO (SQLite)<br/>Sync Ledger + Annotations + SRS + Leases"]
  end

  subgraph Clients["Clients & Companion Bridges"]
    PWA["Web / Mobile PWA<br/>React 19 + Offline Cache + Web Push"]
    Plugin["Obsidian Writeback Plugin (W1, Windows)<br/>Byte-Preserving Local Patcher"]
    CLI["Python Companion CLIs<br/>Kindle / Readest / Web / #flashcards"]
  end

  GH -->|"HMAC Webhook / Read-Only Git Tree"| Worker
  Worker <--> D1
  Worker <--> DO
  PWA <-->|"Same-Origin Cookie + CSRF Guard"| Worker
  Plugin <-->|"6-Digit Paired Bearer (agent_writeback)"| Worker
  CLI -->|"6-Digit Paired Bearer (agent_kindle)"| Worker
```

---

## Required Vault Directory Layout

DailyPress currently indexes the `main` branch of your GitHub repository and classifies Markdown notes under **three fixed top-level column roots** (`packages/parser/src/index.ts`):

```text
<your-obsidian-vault>/
├── 艺术指导日报/                                  # Column: art
│   ├── 01-日报/2026-12-07 <title>.md             # Primary issue (YYYY-MM-DD in filename or frontmatter date)
│   ├── Gemini_深度研读与补充/
│   │   ├── 01-Claude日报深研/2026-12-07 <title>.md
│   │   ├── 02-补充日报/2026-12-07 <title>.md
│   │   ├── 03-补充日报深研/2026-12-07 <title>.md
│   │   └── 04-GPT日报深研/2026-12-07 <title>.md
│   └── GPT_<column>/每期总结/2026-12-07 <title>.md
├── 新知日报/                                      # Column: news (same subfolder structure)
└── 学习日报/                                      # Column: study
    ├── 01-日报/2026-12-07 <title>.md
    ├── 日语/单词/<card>.md                        # Auto-indexed into Study Flashcards (日语 deck)
    ├── 金融/卡片/<card>.md                        # Auto-indexed into Study Flashcards (金融 deck)
    ├── 美学/卡片/<card>.md                        # Auto-indexed into Study Flashcards (美学 deck)
    └── 哲学/卡片/<card>.md                        # Auto-indexed into Study Flashcards (哲学 deck)
```

A ready-to-use synthetic sample vault is included in [`examples/sample-vault/`](./examples/sample-vault/) so you can test ingestion and see a live frontpage immediately.

---

## Quick Start (Local Development & Tests)

### Prerequisites

- **Node.js 22.12+** and npm (required by Wrangler 4)
- **Python 3.11+** (only needed for optional `tools/` sync scripts)
- A **Cloudflare account** (for deploying Workers + D1 + Durable Objects)

### Install, Build, and Run All Tests

```bash
npm ci
npm run build
npm run test:all
```

Run the optional Python companion CLI tests:

```bash
python -m unittest discover -s tools/kindle_sync -p "test_*.py" -v
python -m unittest discover -s tools/auto_sync -p "test_*.py" -v
```

### Local D1 Seeding & Interactive Preview (`scripts/seed_d1_local.ts`)

To preview the sample vault locally against `wrangler dev` and sign in via browser:

1. Copy `.dev.vars.example` to `.dev.vars` and set real local values (at minimum):
   ```dotenv
   APP_ORIGIN=http://localhost:8787
   SESSION_HMAC_SECRET=<32+ random hex chars>
   ADMIN_BOOTSTRAP_SECRET=<32+ random hex chars>
   LOCAL_SEED_KEY=<random local seed key>
   ```
   *(Overriding `APP_ORIGIN=http://localhost:8787` in `.dev.vars` is required so localhost login passes the strict `Origin` check.)*
2. Apply local D1 migrations, start `npm run cf:dev`, and seed `./examples/sample-vault`:
   ```bash
   npx wrangler d1 migrations apply dailypress-db --local
   npm run cf:dev
   # In a second terminal:
   LOCAL_SEED_KEY=<same-key-as-dev-vars> node --experimental-strip-types scripts/seed_d1_local.ts \
     --vault ./examples/sample-vault --url http://localhost:8787 --apply
   ```
3. Open `http://localhost:8787` and sign in once with your `ADMIN_BOOTSTRAP_SECRET`.

---

## Self-Hosting on Cloudflare

1. **Create a D1 database and apply migrations**:
   ```bash
   npx wrangler d1 create dailypress-db
   # Copy the returned database_id into wrangler.jsonc
   npx wrangler d1 migrations apply dailypress-db --remote
   ```
2. **Update `wrangler.jsonc` vars**:
   - `REPO_ID`: your GitHub Markdown repository (`your-username/your-vault`, must use branch `main`).
   - `APP_ORIGIN`: your deployed HTTPS Worker URL with **no trailing slash** (e.g., `https://dailypress.<your-subdomain>.workers.dev`; a trailing slash triggers `503` origin mismatch).
   - `VAPID_SUBJECT`: `mailto:you@example.com`.
   - `WRITEBACK_ENABLED` & `CONSUMER_FILTER_VERIFIED`: both default to `"false"` for safety; enable them only after configuring and testing the W1 Obsidian plugin + `scripts/claude_feedback_filter.ts`.
   - Note: `observability.traces.enabled` is intentionally `false` so private `/v1/calendar/<token>.ics` paths are never recorded in trace spans.
3. **Upload required Worker secrets** (never commit secrets into `wrangler.jsonc` or git):
   ```bash
   npx wrangler secret put SESSION_HMAC_SECRET      # >= 32 random chars (e.g. `openssl rand -hex 32`)
   npx wrangler secret put ADMIN_BOOTSTRAP_SECRET   # >= 32 random chars (single-use first-time browser login)
   npx wrangler secret put GITHUB_PAT               # Fine-grained PAT with Contents: Read-only on REPO_ID
   npx wrangler secret put GITHUB_REPOSITORY_ID     # Numeric GitHub repo ID (`gh api repos/<owner>/<repo> --jq .id`)
   npx wrangler secret put GITHUB_WEBHOOK_SECRET    # Shared HMAC secret for push webhook
   ```
   - **Optional Web Push**: generate a P-256 VAPID keypair (`web-push generate-vapid-keys` or Web Crypto P-256 JWK export) and upload `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_JWK`.
   - **Optional Email Digest**: upload `GMAIL_TO` (any valid email address), `MAIL_FROM`, and `RESEND_API_KEY` (or configure a Cloudflare `send_email` binding named `EMAIL` with a verified sender).
4. **Configure the GitHub Push Webhook**:
   - In your GitHub vault repository **Settings → Webhooks → Add webhook**:
     - **Payload URL**: `<APP_ORIGIN>/v1/webhooks/github`
     - **Content type**: `application/json`
     - **Secret**: exact value uploaded to `GITHUB_WEBHOOK_SECRET`
     - **Events**: Just the `push` event
5. **Build & deploy**:
   ```bash
   npm run cf:deploy
   ```
6. **Bootstrap & operator recovery**:
   - Open `<APP_ORIGIN>` and sign in once with `ADMIN_BOOTSTRAP_SECRET` (single-use; pair extra browsers or plugins via 6-digit codes in **Settings**).
   - If you ever rotate `SESSION_HMAC_SECRET` or lose all browser devices, upload a **new** `ADMIN_BOOTSTRAP_SECRET` via `wrangler secret put`, open `<APP_ORIGIN>` in your browser, and run in DevTools Console (so `Origin` matches `<APP_ORIGIN>` and the `__Host-` session cookie is saved by the browser):
     ```js
     await fetch('/v1/auth/bootstrap', {
       method: 'POST',
       headers: { 'content-type': 'application/json' },
       body: JSON.stringify({ bootstrapSecret: '<NEW_SECRET>', deviceName: 'Recovery', recover: true }),
     });
     location.reload();
     ```
     This atomically revokes prior browser sessions and push subscriptions before issuing a fresh session.

---

## Obsidian Writeback Plugin Setup (Windows Desktop)

> The W1 writeback plugin (`apps/obsidian-plugin`) currently targets **Windows desktop Obsidian** so only one designated workstation writes back to a synced vault.

```bash
npm run build:plugin
```

Copy `apps/obsidian-plugin/dist/manifest.json` and `apps/obsidian-plugin/dist/main.js` into `<YourVault>/.obsidian/plugins/daily-reader-writeback/`, enable the plugin in Obsidian, and configure:
- **Cloud Server Origin**: your self-hosted HTTPS Worker URL
- **Expected GitHub Repository (`owner/repo`)**: must match `REPO_ID` on your Worker (writeback is blocked if blank or mismatched)
- Pair via the 6-digit code in DailyPress **Settings** (`agent_writeback` scope). The bearer token is stored in Obsidian's vault-external `localStorage` (not in `.obsidian/plugins/.../data.json`).

---

## Companion Python Sync CLIs (`tools/`)

Both companion tools use only the Python standard library and respect environment variables:
- `DAILYPRESS_VAULT` — path to your local Obsidian vault
- `DAILYPRESS_ORIGIN` — your self-hosted DailyPress Worker HTTPS URL (HTTP is rejected except for loopback development; redirects are disabled)
- `DAILYPRESS_CACHE_DIR` — optional cache directory (defaults to your OS user cache dir; credentials saved with `0600` permissions)
- `DAILYPRESS_FLASHCARD_EXCLUDE_DIRS` — optional comma-separated top-level folders to skip during `#flashcards` scanning

```bash
# Pair once with 6-digit code (agent_kindle scope)
python tools/kindle_sync/kindle_sync.py --origin https://your-dailypress.workers.dev --pair

# Sync Kindle My Clippings.txt, Readest, or web highlights
python tools/kindle_sync/kindle_sync.py --clippings /path/to/My\ Clippings.txt --push
python tools/kindle_sync/kindle_sync.py --source-readest --push
python tools/kindle_sync/kindle_sync.py --source-web --push
```

> Note: Daily digest cutoffs and SRS day boundaries currently use `Asia/Shanghai` (`UTC+8`, daily 18:30 cutoff).

---

## License

MIT © 2026 [riliqueli](https://github.com/riliqueli)
