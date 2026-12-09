#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative as relativePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { classifyPath, parseVaultMarkdown, ROOTS } from '@daily-reader/parser';

export const DEFAULT_VAULT = process.env.DAILYPRESS_VAULT ?? '';
export function trackedFiles(vault: string) {
  // Stage listing is read-only and avoids Git ignore rules accidentally selecting private untracked notes.
  const result = execFileSync('git', ['--no-optional-locks', '-C', vault, 'ls-files', '--stage', '-z', '--', ...Object.keys(ROOTS)], {
    maxBuffer: 16 * 1024 * 1024, windowsHide: true, encoding: 'utf8'
  });
  const files: string[] = [];
  for (const entry of result.split('\0').filter(Boolean)) {
    const match = entry.match(/^100(?:644|755) [a-f0-9]{40} 0\t([^\0]+)$/);
    if (match && classifyPath(match[1])) files.push(match[1]);
  }
  return [...new Set(files)].sort();
}
export async function vaultBytes(root: string, relative: string) {
  const path = join(root, relative);
  const entry = await lstat(path);
  if (!entry.isFile() || entry.isSymbolicLink() || entry.size > 512_000) throw new Error('Unsupported local vault file: ' + relative);
  const absolute = await realpath(path);
  const within = relativePath(root, absolute);
  if (!within || within === '..' || within.startsWith('..\\') || within.startsWith('../') || isAbsolute(within)) {
    throw new Error('Vault target is outside root');
  }
  return readFile(absolute);
}

export function committedFiles(root: string, commit: string) {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('Expected an immutable Git commit');
  const tree = execFileSync('git', ['--no-optional-locks', '-C', root, 'ls-tree', '-r', '-z', commit, '--', ...Object.keys(ROOTS)],
    { maxBuffer: 16 * 1024 * 1024, windowsHide: true, encoding: 'utf8' });
  return tree.split('\0').flatMap(entry => {
    const match = entry.match(/^100(?:644|755) blob ([a-f0-9]{40})\t([^\0]+)$/);
    return match && classifyPath(match[2]) ? [{ oid: match[1], path: match[2] }] : [];
  });
}

type SeedFile = { path: string; bytes: string };
type SeedResult = { total: number; ready: boolean; finalizing: boolean };

async function main() {
  const { values } = parseArgs({ options: {
    vault: { type: 'string', default: DEFAULT_VAULT }, url: { type: 'string' },
    target: { type: 'string' }, apply: { type: 'boolean' }
  } });
  if (values.target && values.url) throw new Error('Use either --target for HTTPS or --url for loopback');
  if (!values.vault) throw new Error('Please pass --vault <path-to-obsidian-vault> or set DAILYPRESS_VAULT');
  const root = await realpath(values.vault);
  const remote = values.target !== undefined;
  const isGitRepo = (() => {
    try {
      execFileSync('git', ['--no-optional-locks', '-C', root, 'rev-parse', '--is-inside-work-tree'], { stdio: 'ignore', windowsHide: true });
      return true;
    } catch {
      return false;
    }
  })();
  const sourceCommit = isGitRepo
    ? execFileSync('git', ['--no-optional-locks', '-C', root, 'rev-parse', '--verify', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim()
    : undefined;
  if (remote && !sourceCommit) throw new Error('Remote seed requires a Git repository with a valid HEAD commit');
  const inputs = sourceCommit ? committedFiles(root, sourceCommit) :
    trackedFiles(root).map(path => ({ path, oid: null }));
  if (!inputs.length) throw new Error('No tracked Markdown files in the three daily-report directories');
  let endpoint: URL | null = null;
  const key = remote ? process.env.REMOTE_SEED_KEY : (process.env.LOCAL_SEED_KEY ?? process.env.DAILY_READER_LOCAL_SEED_KEY);
  if (remote || values.apply) {
    const base = new URL(values.target ?? values.url ?? 'http://localhost:8787');
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
    if (base.username || base.password || base.pathname !== '/' || base.search || base.hash ||
        (remote ? base.protocol !== 'https:' || !key || !/^[A-Za-z0-9_-]{32,256}$/.test(key) :
          base.protocol !== 'http:' || !loopback || !key)) {
      throw new Error('Seed requires an origin and the dedicated environment key');
    }
    endpoint = new URL(remote ? '/v1/_remote/seed' : '/v1/_local/seed', base);
  }

  let bytes = 0, chunks = 0, batches = 0;
  let status: SeedResult | undefined;
  let pending: SeedFile[] = [];
  let pendingBytes = 0;
  async function submit(files: SeedFile[], finish: boolean) {
    const encoded = JSON.stringify({ files, finish, sourceCommit, expectedCount: remote ? inputs.length : undefined });
    for (let attempt = 0; attempt < 4; attempt++) {
      const response = await fetch(endpoint!, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000),
        headers: { 'Content-Type': 'application/json',
          [remote ? 'X-Daily-Reader-Remote-Seed-Key' : 'X-Daily-Reader-Seed-Key']: key! },
        body: encoded });
      if (response.ok) {
        batches++;
        return await response.json() as SeedResult;
      }
      if (response.status !== 503 || attempt === 3) {
        const errBody = await response.text().catch(() => '');
        throw new Error('Seed failed after ' + batches + ' requests: HTTP ' + response.status + ' ' + errBody.slice(0, 300));
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(8000, 1000 * 2 ** attempt)));
    }
    throw new Error('Seed retry exhausted');
  }
  async function flush() {
    if (!endpoint || pending.length === 0) return;
    status = await submit(pending, false);
    pending = [];
    pendingBytes = 0;
  }
  for (const input of inputs) {
    if (status?.ready || status?.finalizing) break;
    const data = input.oid ? execFileSync('git', ['--no-optional-locks', '-C', root, 'cat-file', 'blob', input.oid], {
      maxBuffer: 512_001, windowsHide: true
    }) : await vaultBytes(root, input.path);
    if (data.length > 512_000) throw new Error('Seed document exceeds 512 KB: ' + input.path);
    const doc = await parseVaultMarkdown(input.path, data);
    if (!doc) throw new Error('Seed document rejected: ' + input.path);
    bytes += data.length;
    chunks += doc.ftsChunks.length;
    if (endpoint) {
      const file = { path: input.path, bytes: data.toString('base64url') };
      const size = Buffer.byteLength(JSON.stringify(file));
      if (pending.length === 8 || pendingBytes + size > 256_000) await flush();
      if (status?.ready || status?.finalizing) break;
      pending.push(file);
      pendingBytes += size;
      if (size > 256_000) await flush(); // A large Markdown file gets its own request.
    }
  }
  if (endpoint) {
    await flush();
    for (let page = 0; !status?.ready && page < 200; page++) status = await submit([], true);
    if (!status?.ready || status.total !== inputs.length) throw new Error('Seed count or finalization did not match the snapshot');
  }
  if (remote) console.log('Remote seed complete. Delete REMOTE_SEED_KEY with wrangler secret delete before enabling regular sync.');
  console.log(JSON.stringify({ mode: remote ? 'remote-import' : endpoint ? 'local-import' : 'dry-run',
    documents: inputs.length, bytes, chunks, batches, ...(sourceCommit ? { sourceCommit } : {}) }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error instanceof Error ? error.message : 'Seed failed'); process.exitCode = 1; });
}
