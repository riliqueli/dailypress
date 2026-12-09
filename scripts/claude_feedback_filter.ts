#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { diffLines } from 'diff';
import { isPodcastTranscriptPath, stripManagedBlockBytes } from '@daily-reader/contract';
import { classifyPath, ROOTS } from '@daily-reader/parser';
import type { ColumnKey } from '@daily-reader/contract';

const decoder = new TextDecoder('utf-8', { fatal: true });
const hash = (value: string) => /^[a-f0-9]{40}$/.test(value);
const empty = new Uint8Array();
export interface FilteredFeedback {
  commit: string;
  feedback: Array<{ path: string; lines: string[] }>;
  paused: Array<{ path: string; reason: string }>;
}
const git = (repo: string, args: string[]) => execFileSync('git', ['--no-optional-locks', '--literal-pathspecs', '-C', repo, ...args],
  { maxBuffer: 16 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' } });

function blob(repo: string, commit: string | null, path: string): Uint8Array {
  if (!commit) return empty;
  const tree = decoder.decode(git(repo, ['ls-tree', '-z', '--full-tree', commit, '--', path]));
  if (!tree) return empty;
  const match = tree.match(/^100(?:644|755) blob ([a-f0-9]{40})\t([^\0]+)\0$/);
  if (!match || match[2] !== path) throw new Error('UNSUPPORTED_GIT_ENTRY');
  return git(repo, ['cat-file', 'blob', match[1]]);
}
export function filterFeedback(repo: string, commit: string, column: ColumnKey): FilteredFeedback {
  if (!hash(commit)) throw new Error('Expected 40-character commit ID');
  const root = Object.entries(ROOTS).find(([, value]) => value === column)?.[0];
  if (!root) throw new Error('Unknown feedback column');
  const lineage = decoder.decode(git(repo, ['rev-list', '--parents', '-n', '1', commit])).trim().split(' ');
  if (lineage[0] !== commit || lineage.some(value => !hash(value))) throw new Error('Invalid feedback history');
  // First parent follows the state actually visible on main before a merge.
  const parent = lineage[1] ?? null;
  const paths = decoder.decode(git(repo, parent ?
    ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '--no-renames', '-z', parent, commit, '--', root] :
    ['ls-tree', '-r', '-z', '--name-only', '--full-tree', commit, '--', root])).split('\0').filter(Boolean);
  const output: FilteredFeedback = { commit, feedback: [], paused: [] };
  for (const path of paths) {
    if (isPodcastTranscriptPath(path)) continue;
    const info = classifyPath(path);
    if (!info || info.column !== column || info.source !== 'claude') continue;
    try {
      const before = stripManagedBlockBytes(blob(repo, parent, path));
      const after = stripManagedBlockBytes(blob(repo, commit, path));
      if (!before.ok || !after.ok) {
        output.paused.push({ path, reason: before.ok ? after.ok ? 'UNKNOWN' : after.reason : before.reason });
        continue;
      }
      const oldText = decoder.decode(before.strippedBytes).replace(/\r\n/g, '\n');
      const newText = decoder.decode(after.strippedBytes).replace(/\r\n/g, '\n');
      const unownedBlockMaterial = /<!--\s*daily-reader\s*:|^[^\n]* \^dr-[0-7][0-9A-HJKMNP-TV-Z]{25}[ \t]*$/m;
      if (unownedBlockMaterial.test(oldText) || unownedBlockMaterial.test(newText)) {
        output.paused.push({ path, reason: 'UNOWNED_MANAGED_MATERIAL' });
        continue;
      }
      const additions = diffLines(oldText, newText).filter(part => part.added).flatMap(part =>
        part.value.split('\n').filter(line => line.trim() !== ''));
      if (additions.length) output.feedback.push({ path, lines: additions });
    } catch { output.paused.push({ path, reason: 'BLOB_OR_DIFF_UNAVAILABLE' }); }
  }
  return output;
}

function main() {
  const { values } = parseArgs({ options: {
    repo: { type: 'string' }, commit: { type: 'string', multiple: true }, column: { type: 'string' }
  } });
  if (!values.repo || !values.commit?.length || !['art', 'news', 'study'].includes(values.column ?? '')) {
    throw new Error('Usage: node scripts/claude_feedback_filter.ts --repo PATH --column art|news|study --commit SHA [--commit SHA]');
  }
  const results = [...new Set(values.commit)].map(commit => filterFeedback(values.repo!, commit, values.column as ColumnKey));
  process.stdout.write(JSON.stringify({ results }) + '\n');
  if (results.some(result => result.paused.length)) process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); }
  catch { process.stderr.write('Feedback filter failed. Pause feedback and inspect the configured repository and commits.\n'); process.exitCode = 1; }
}
