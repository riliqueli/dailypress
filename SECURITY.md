# Security Policy

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.
Instead, use GitHub's private vulnerability reporting feature (**Security → Advisories → Report a vulnerability**) on `riliqueli/dailypress`.

## Security Model & Self-Hosting Checklist

- **Never commit secrets**: Keep `.dev.vars` local and upload production secrets exclusively via `wrangler secret put`.
- **Use strong random secrets**: `SESSION_HMAC_SECRET` and `ADMIN_BOOTSTRAP_SECRET` must be at least 32 random characters; placeholder values are rejected at runtime.
- **Least-privilege tokens**:
  - `GITHUB_PAT` should be a fine-grained token with **Contents: Read-only** access to your target Markdown repository only.
  - Device pairing uses narrow scopes (`user_session`, `agent_writeback`, `agent_kindle`) with revocable device IDs.
- **Obsidian Writeback Guardrails**: The W1 desktop plugin verifies HTTPS origin, explicit `expectedRepoId` (`owner/repo`), `expectedRepoRef`, symlink/hardlink exclusion, and pre-write SHA-256 byte checks before modifying any local file.
- **Keep private notes out of Git**: `tools/kindle_sync/kindle_sync.py` asserts that target archive directories are ignored and untracked by Vault Git before writing local highlights.
