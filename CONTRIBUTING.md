# Contributing to DailyPress

Thank you for your interest in contributing to DailyPress!

## Development Workflow

1. Fork the repository and create a topic branch from `main`.
2. Install dependencies with `npm ci`.
3. Make focused, minimal changes and add unit or Miniflare integration tests covering your behavior.
4. Run all checks before opening a pull request:
   ```bash
   npm run build
   npm run test:all
   python -m unittest discover -s tools/kindle_sync -p "test_*.py" -v
   python -m unittest discover -s tools/auto_sync -p "test_*.py" -v
   ```

## Guidelines

- Keep all tests hermetic (never depend on local Obsidian vaults, external networks, or machine-specific drive paths).
- Never commit `.dev.vars`, `.npmrc`, real Cloudflare `database_id` values, personal domains, or private notes.
- Preserve byte-exact Markdown patch semantics (LF/CRLF, UTF-8 BOM, and trailing newline invariance) in `packages/contract` and `apps/obsidian-plugin`.
