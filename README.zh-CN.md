# DailyPress

**可自托管的编辑部风格日报阅读器、中文 FTS5 全文检索、间隔重复闪卡与书摘回顾系统，以及字节保真 Obsidian 写回桥接器**，基于 **Cloudflare Workers + D1 + SQLite Durable Objects** 构建。

[English README](./README.md) · [安全策略](./SECURITY.md) · [贡献指南](./CONTRIBUTING.md) · [Agent 指南](./AGENTS.md)

---

## 核心特性

- **编辑部头版与离线 PWA 阅读**：将 Git 同步的 Markdown 专栏日报与深度研读配对呈现为报刊风格界面，内置 KaTeX 公式、Obsidian Callout、双链解析、反向链接与语音朗读（TTS）。
- **Cloudflare D1 中文 FTS5 检索**：内置 NFKC 归一化与重叠中文分片（`packages/contract` + `packages/parser`），支持安全转义查询与精准高亮片段。
- **统一每日回顾与间隔重复（SRS）**：基于 SQLite Durable Object（`ReaderAccountDO`），聚合学习闪卡、Obsidian `#flashcards` 私有笔记、Kindle `My Clippings.txt`、Readest 与网页划线。
- **字节保真 Obsidian 本地写回插件（`apps/obsidian-plugin`，Windows 桌面端）**：通过 6 位配对码（`agent_writeback`）领取云端批注，Token 存储在 Vault 之外的 `localStorage`，严格校验 `expectedRepoId` / `expectedRepoRef` 与文件描述符字节哈希，在不改动原有换行符（LF/CRLF）、UTF-8 BOM 及无关行的前提下安全写回托管区块。
- **多通道每日推送**：支持 RFC 8291 加密 Web Push（VAPID P-256）、私有 `.ics` 日历订阅（默认按北京时间 `18:30` / `10:30 UTC` 截稿）与可选 Resend / Cloudflare `send_email` 邮件摘要。

---

## 支持的 Vault 目录结构

DailyPress 默认索引 GitHub 仓库的 `main` 分支，并按以下 **三个固定顶层目录** 解析专栏（详见 `packages/parser/src/index.ts`；仓库内已附带可直接验收的 [`examples/sample-vault/`](./examples/sample-vault/)）：

```text
<你的 Obsidian Vault>/
├── 艺术指导日报/
│   ├── 01-日报/2026-12-07 <标题>.md
│   ├── Gemini_深度研读与补充/
│   │   ├── 01-Claude日报深研/2026-12-07 <标题>.md
│   │   ├── 02-补充日报/2026-12-07 <标题>.md
│   │   ├── 03-补充日报深研/2026-12-07 <标题>.md
│   │   └── 04-GPT日报深研/2026-12-07 <标题>.md
│   └── GPT_<栏目>/每期总结/2026-12-07 <标题>.md
├── 新知日报/（同上子目录结构）
└── 学习日报/
    ├── 01-日报/2026-12-07 <标题>.md
    ├── 日语/单词/<卡片>.md      # 自动提取为「日语」学习闪卡
    ├── 金融/卡片/<卡片>.md      # 自动提取为「金融」学习闪卡
    ├── 美学/卡片/<卡片>.md      # 自动提取为「美学」学习闪卡
    └── 哲学/卡片/<卡片>.md      # 自动提取为「哲学」学习闪卡
```

---

## 本地构建、测试与本地 Seed 预览

需要 **Node.js 22.12+**（Wrangler 4 要求），配套同步脚本需 **Python 3.11+**：

```bash
npm ci
npm run build
npm run test:all
python -m unittest discover -s tools/kindle_sync -p "test_*.py" -v
python -m unittest discover -s tools/auto_sync -p "test_*.py" -v
```

使用内置示例 Vault 本地导入并登录预览：

1. 复制 `.dev.vars.example` 为 `.dev.vars`，并填入以下本地开发值（缺一不可）：
   ```dotenv
   APP_ORIGIN=http://localhost:8787
   SESSION_HMAC_SECRET=<32位以上随机字符>
   ADMIN_BOOTSTRAP_SECRET=<32位以上随机字符>
   LOCAL_SEED_KEY=<本地导入密钥>
   ```
   > 将 `APP_ORIGIN` 设为 `http://localhost:8787` 后，本地浏览器才能通过严格的 `Origin` 校验并完成首次引导登录。
2. 执行本地 D1 迁移、启动 `npm run cf:dev` 并导入示例目录：
   ```bash
   npx wrangler d1 migrations apply dailypress-db --local
   npm run cf:dev
   # 在第二个终端执行：
   LOCAL_SEED_KEY=<与.dev.vars一致> node --experimental-strip-types scripts/seed_d1_local.ts \
     --vault ./examples/sample-vault --url http://localhost:8787 --apply
   ```
3. 浏览器打开 `http://localhost:8787`，输入 `ADMIN_BOOTSTRAP_SECRET` 完成首次登录预览。

---

## 自托管部署（Cloudflare Workers + D1 + DO）

1. **创建 D1 数据库并执行迁移**：
   ```bash
   npx wrangler d1 create dailypress-db
   # 将返回的 database_id 填入 wrangler.jsonc
   npx wrangler d1 migrations apply dailypress-db --remote
   ```
2. **修改 `wrangler.jsonc` 中的 `vars`**：
   - `REPO_ID`：你的 GitHub Markdown 仓库（`your-username/your-vault`，需使用 `main` 分支）。
   - `APP_ORIGIN`：你的 Worker HTTPS 域名，**严禁带末尾斜杠**（如 `https://dailypress.<subdomain>.workers.dev`）。
   - `VAPID_SUBJECT`：联系邮箱（`mailto:you@example.com`）。
   - `WRITEBACK_ENABLED` 与 `CONSUMER_FILTER_VERIFIED` 默认均为 `"false"`，仅在你确认配置好 W1 插件与 `scripts/claude_feedback_filter.ts` 后再开启。
   - `observability.traces.enabled` 默认关闭，避免把私有 `/v1/calendar/<token>.ics` 路径写入追踪 Span。
3. **上传生产密钥（严禁写入仓库）**：
   ```bash
   npx wrangler secret put SESSION_HMAC_SECRET      # >= 32 位随机字符
   npx wrangler secret put ADMIN_BOOTSTRAP_SECRET   # >= 32 位随机字符（首次登录一次性引导密钥）
   npx wrangler secret put GITHUB_PAT               # 目标仓库 Contents 只读细粒度 PAT
   npx wrangler secret put GITHUB_REPOSITORY_ID     # 仓库数字 ID（`gh api repos/<owner>/<repo> --jq .id`）
   npx wrangler secret put GITHUB_WEBHOOK_SECRET    # GitHub Push Webhook HMAC 密钥
   ```
   可选密钥：`VAPID_PUBLIC_KEY`、`VAPID_PRIVATE_JWK`（P-256 密钥对）、`GMAIL_TO`（任意有效收件邮箱）、`MAIL_FROM`、`RESEND_API_KEY`（或在 `wrangler.jsonc` 配置 Cloudflare `send_email` 绑定 `EMAIL`）。
4. **配置 GitHub Push Webhook**：
   - Payload URL：`<APP_ORIGIN>/v1/webhooks/github`，Content type：`application/json`，Secret 与 `GITHUB_WEBHOOK_SECRET` 一致，仅勾选 `push` 事件。
5. **构建并部署**：
   ```bash
   npm run cf:deploy
   ```
6. **引导登录与失联恢复**：
   - 首次打开 `<APP_ORIGIN>` 用 `ADMIN_BOOTSTRAP_SECRET` 登录，之后在网页端「设置」里用 6 位码配对其他设备或插件。
   - 若轮换 `SESSION_HMAC_SECRET` 或所有浏览器会话全部失效，先用 `wrangler secret put` 上传新的 `ADMIN_BOOTSTRAP_SECRET`，再在浏览器打开 `<APP_ORIGIN>` 并于开发者工具控制台执行（确保 `Origin` 匹配且浏览器保存 `__Host-` 会话 Cookie）：
     ```js
     await fetch('/v1/auth/bootstrap', {
       method: 'POST',
       headers: { 'content-type': 'application/json' },
       body: JSON.stringify({ bootstrapSecret: '<NEW_SECRET>', deviceName: 'Recovery', recover: true }),
     });
     location.reload();
     ```
     该操作会原子吊销旧浏览器会话及其推送订阅，并签发全新会话。
7. **配置 Obsidian W1 写回插件（Windows 桌面端）**：
   运行 `npm run build:plugin`，将 `apps/obsidian-plugin/dist/manifest.json` 与 `apps/obsidian-plugin/dist/main.js` 复制到 `<Vault>/.obsidian/plugins/daily-reader-writeback/`，配置自托管 Worker 地址与 `owner/repo` 仓库标识后完成 6 位配对。

---

## 开源协议

MIT © 2026 [riliqueli](https://github.com/riliqueli)
