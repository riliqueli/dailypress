import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = process.cwd();

function getReleaseFiles(): string[] {
  try {
    const out = execFileSync('git', ['-c', 'core.quotepath=false', 'ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' });
    return out
      .split('\0')
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (['.git', 'node_modules', '.wrangler', 'dist', '__pycache__'].includes(entry.name)) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) out.push(relative(ROOT, full).replace(/\\/g, '/'));
      }
    };
    walk(ROOT);
    return out;
  }
}

test('required open-source files and sample vault exist and local secrets are never tracked', () => {
  const required = [
    'LICENSE',
    'README.md',
    'README.zh-CN.md',
    'SECURITY.md',
    'CONTRIBUTING.md',
    'AGENTS.md',
    '.dev.vars.example',
    '.github/workflows/ci.yml',
    'wrangler.jsonc',
    'examples/sample-vault/艺术指导日报/01-日报/2026-12-07 示例头版.md',
  ];
  for (const rel of required) {
    assert.equal(existsSync(join(ROOT, rel)), true, `Missing required file: ${rel}`);
  }

  const tracked = new Set(getReleaseFiles());
  const forbiddenTracked = ['.dev.vars', '.env', '.env.local', '.env.prod.local', '.npmrc', 'GEMINI.md'];
  for (const rel of forbiddenTracked) {
    assert.equal(tracked.has(rel), false, `Forbidden local file is tracked: ${rel}`);
  }
});

test('package metadata is aligned and package-lock.json uses official npm registry', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const pluginManifest = JSON.parse(readFileSync(join(ROOT, 'apps/obsidian-plugin/manifest.json'), 'utf8'));

  assert.equal(pkg.name, 'dailypress');
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.author, 'riliqueli');
  assert.equal(pluginManifest.author, 'riliqueli');

  const lock = readFileSync(join(ROOT, 'package-lock.json'), 'utf8');
  assert.equal(/registry\.(?:npmmirror|taobao)/i.test(lock), false, 'package-lock.json must use registry.npmjs.org');
});

test('wrangler.jsonc uses template placeholders, safe defaults, and disables automatic path tracing', () => {
  const raw = readFileSync(join(ROOT, 'wrangler.jsonc'), 'utf8');
  const parsed = JSON.parse(raw);

  assert.equal(parsed.d1_databases?.[0]?.database_id, 'REPLACE_WITH_YOUR_D1_DATABASE_ID');
  assert.equal(parsed.vars?.REPO_ID, 'your-github-username/your-obsidian-vault');
  assert.equal(parsed.vars?.APP_ORIGIN, 'https://your-dailypress.workers.dev');
  assert.equal(parsed.vars?.WRITEBACK_ENABLED, 'false');
  assert.equal(parsed.vars?.CONSUMER_FILTER_VERIFIED, 'false');
  assert.equal(parsed.observability?.logs?.invocation_logs, false);
  assert.equal(parsed.observability?.traces?.enabled, false);
  assert.equal(/account_id/i.test(raw), false, 'wrangler.jsonc must not hardcode account_id');
});

test('all release files contain zero hardcoded machine paths, private keys, or non-placeholder deployments', () => {
  const files = getReleaseFiles().filter((rel) => rel !== 'package-lock.json' && !rel.endsWith('.png'));
  const genericPatterns: Array<[string, RegExp]> = [
    ['Windows user profile path', /[A-Za-z]:\\Users\\/i],
    ['Hardcoded local dev cache path', /[A-Za-z]:[/\\]dev_cache/i],
    ['Hardcoded local workspace root', /[A-Za-z]:[/\\]antigravity/i],
    ['Non-placeholder workers.dev deployment URL', /https?:\/\/(?!your-dailypress\.workers\.dev|(?:[a-z0-9-]+\.)?example\.workers\.dev|dailypress\.example\.workers\.dev)[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev/i],
    ['Non-example Gmail address', /\b(?!test@gmail\.com|user@gmail\.com|example@gmail\.com|you@gmail\.com)[a-z0-9._%+-]+@gmail\.com\b/i],
    ['Inline private key material', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ];

  const violations: string[] = [];
  for (const rel of files) {
    const content = readFileSync(join(ROOT, rel), 'utf8');
    for (const [label, regex] of genericPatterns) {
      if (regex.test(content)) {
        violations.push(`${rel}: matched ${label}`);
      }
    }
  }
  assert.deepEqual(violations, [], `OSS hygiene violations:\n${violations.join('\n')}`);
});
