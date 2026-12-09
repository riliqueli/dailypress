import { isPodcastTranscriptPath } from '@daily-reader/contract';
import { parseVaultMarkdown, classifyPath, ROOTS, PARSER_VERSION, VaultContentError, gitBlobSha } from '@daily-reader/parser';
import type { RemoteBlock, ParsedDocument } from '@daily-reader/parser';
import { ApiError, fromBase64url, hex, iso, REPO_REF, ulid, verifyMac } from '../core.ts';
import type { Env } from '../core.ts';
import type { Store, RegistryRow } from '../do/storage.ts';
import { deleteProjectionDoc, finishProjection, graphIndex, metaProjection, projectDocument, projectGraphPage, setProjection } from './projection.ts';
import type { Evidence } from './projection.ts';
import { mirrorPublications, restorePublications } from './publications.ts';

export interface ManifestEntry { path: string; sha: string; size?: number }
interface TreeEntry { path: string; sha: string; type: string; mode: string; size?: number }
interface TreeResponse { tree: TreeEntry[]; truncated?: boolean }
type PlanItem = { id: string; path: string; sha: string; size?: number; historical: boolean } | { id: string; deleted: true };
interface SyncJob {
  head: string; historical: boolean; rebuildEpoch?: number; phase: 'tree' | 'plan' | 'apply' | 'graph' | 'finish' | 'verify_deletes';
  todo: Array<{ sha: string; prefix: string }>; recursive: boolean; entries: ManifestEntry[];
  items: PlanItem[]; index: number; after: string; graphDirty: boolean; failed: string[]; evidence: Array<{
    id: string; blobSha: string; block: RemoteBlock
  }>;
}

export async function validWebhookSignature(secret: string, payload: Uint8Array, signature: string) {
  const digest = signature.startsWith('sha256=') ? signature.slice(7) : '';
  if (!hex(digest)) return false;
  const bytes = Uint8Array.from(digest.match(/../g)!, part => Number.parseInt(part, 16));
  return verifyMac(secret, payload, bytes);
}

export class GitHubRead {
  #env: Env;
  #fetch: typeof fetch;
  constructor(env: Env, send = fetch) { this.#env = env; this.#fetch = send; }
  private async get<T>(suffix: string) {
    if (!this.#env.GITHUB_PAT || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(this.#env.REPO_ID)) {
      throw new ApiError(503, 'UPSTREAM_UNAVAILABLE', 'GitHub read credentials are unavailable');
    }
    const send = this.#fetch;
    const response = await send('https://api.github.com/repos/' + this.#env.REPO_ID + suffix,
      { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(9500), headers: {
        Authorization: 'Bearer ' + this.#env.GITHUB_PAT, 'User-Agent': 'daily-reader-worker',
        Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28'
      } });
    if (!response.ok) throw new ApiError(503, 'UPSTREAM_UNAVAILABLE', 'GitHub read failed');
    return await response.json() as T;
  }
  async head() {
    const ref = await this.get<{ ref: string; object: { sha: string } }>('/git/ref/heads/main');
    if (ref.ref !== REPO_REF || !hex(ref.object.sha, 40)) throw new Error('Unexpected Git ref');
    const commit = await this.get<{ tree: { sha: string } }>('/git/commits/' + ref.object.sha);
    if (!hex(commit.tree.sha, 40)) throw new Error('Invalid tree identifier');
    return { head: ref.object.sha, tree: commit.tree.sha };
  }
  async tree(sha: string, recursive = false) {
    if (!hex(sha, 40)) throw new Error('Invalid tree SHA');
    const result = await this.get<TreeResponse>('/git/trees/' + sha + (recursive ? '?recursive=1' : ''));
    if (!Array.isArray(result.tree)) throw new Error('Invalid tree response');
    return result;
  }
  async blob(sha: string) {
    if (!hex(sha, 40)) throw new Error('Invalid blob SHA');
    if (!this.#env.GITHUB_PAT || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(this.#env.REPO_ID)) {
      throw new ApiError(503, 'UPSTREAM_UNAVAILABLE', 'GitHub read credentials are unavailable');
    }
    const send = this.#fetch;
    const response = await send('https://api.github.com/repos/' + this.#env.REPO_ID + '/git/blobs/' + sha,
      { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(9500), headers: {
        Authorization: 'Bearer ' + this.#env.GITHUB_PAT, 'User-Agent': 'daily-reader-worker',
        Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28'
      } });
    if (response.status === 404 || response.status === 422) {
      throw new VaultContentError(`Unreadable GitHub blob (${response.status})`);
    }
    if (!response.ok) throw new ApiError(503, 'UPSTREAM_UNAVAILABLE', 'GitHub read failed');
    const contentLen = Number(response.headers.get('content-length') || '0');
    // 512 KB base64 JSON envelope is safely under 750 KB; reject oversized responses before JSON parsing
    if (Number.isFinite(contentLen) && contentLen > 750_000) {
      throw new VaultContentError('Blob response exceeds 512 KB limit');
    }
    const result = await response.json() as { sha: string; encoding: string; content: string; size: number };
    if (result.sha !== sha || result.encoding !== 'base64') throw new VaultContentError('Unsupported blob');
    if (result.size > 512_000) throw new VaultContentError('Blob exceeds 512 KB limit');
    const bytes = fromBase64url(result.content.replace(/\s|=/g, '').replace(/\+/g, '-').replace(/\//g, '_'));
    if (bytes.byteLength !== result.size) throw new Error('Truncated blob');
    return bytes;
  }
}

export function treeEntries(result: TreeResponse, prefix: string, recursive: boolean) {
  const entries: ManifestEntry[] = [], subtrees: SyncJob['todo'] = [];
  for (const entry of result.tree) {
    if (typeof entry.path !== 'string' || !hex(entry.sha, 40) ||
        (!recursive && entry.path.includes('/')) || entry.path.split('/').some(p => !p || p === '.' || p === '..')) {
      throw new Error('Invalid Git tree entry');
    }
    const path = prefix ? prefix + '/' + entry.path : entry.path;
    if (isPodcastTranscriptPath(path) || isPodcastTranscriptPath(path + '/')) continue;
    if (entry.type === 'tree' && !recursive && Object.hasOwn(ROOTS, path.split('/')[0])) {
      subtrees.push({ sha: entry.sha, prefix: path });
    }
    if (entry.type === 'blob' && (entry.mode === '100644' || entry.mode === '100755') && classifyPath(path)) {
      entries.push({ path, sha: entry.sha, ...(typeof entry.size === 'number' ? { size: entry.size } : {}) });
    }
  }
  return { entries, subtrees };
}

export class GitHubSync {
  #s: Store;
  #env: Env;
  #github: GitHubRead;
  #graph?: Awaited<ReturnType<typeof graphIndex>>;
  #working = false;
  readonly invalidateFlashcards: () => void;
  constructor(store: Store, env: Env, github = new GitHubRead(env), invalidateFlashcards = () => {}) {
    this.#s = store; this.#env = env; this.#github = github; this.invalidateFlashcards = invalidateFlashcards;
  }
  wake(now: number, delivery?: string) {
    return this.#s.transaction(() => {
      if (delivery && this.#s.one('SELECT id FROM webhook_receipts WHERE id=?', delivery)) return false;
      if (delivery) this.#s.run('INSERT INTO webhook_receipts VALUES (?,?)', delivery, now);
      this.#s.set('sync_wake_generation', this.#s.num('sync_wake_generation') + 1);
      this.#s.set('sync_due', now);
      return true;
    });
  }
  next() { return this.#s.meta('sync_due') === undefined ? null : this.#s.num('sync_due'); }

  get busy() { return this.#working || this.#s.meta('sync_job') !== undefined; }

  private get db() { return this.#env.DB; }
  private save(job: SyncJob) { this.#s.set('sync_job', JSON.stringify(job)); }

  async run(now: number, verify: (id: string, commit: string, evidence: Evidence) => void,
    verifyDeletes: (id: string, commit: string, blob: string, bytes: Uint8Array) => void) {
    const due = this.next();
    if (this.#working || due === null || due > now || !this.#env.GITHUB_PAT) return;
    this.#working = true;
    try {
      await this.step(now, verify, verifyDeletes);
      const generation = this.#s.num('sync_wake_generation');
      const pending = Boolean(this.#s.meta('sync_job')) || generation !== this.#s.num('sync_applied_wake');
      if (pending) this.#s.set('sync_due', now + 1000);
      else this.#s.run("DELETE FROM account_meta WHERE key='sync_due'");
      this.#s.set('sync_failures', 0);
    } catch {
      const attempts = this.#s.num('sync_failures') + 1;
      this.#s.set('sync_failures', attempts);
      this.#s.set('sync_due', now + Math.min(900_000, 5000 * 2 ** Math.min(attempts, 8)));
    } finally { this.#working = false; }
  }

  private async step(now: number, verify: Parameters<GitHubSync['run']>[1], verifyDeletes: Parameters<GitHubSync['run']>[2]) {
    let serialized: string | undefined = this.#s.meta('sync_job');
    if (serialized && this.#s.num('sync_failures') >= 3) {
      const stalled = JSON.parse(serialized) as SyncJob;
      const latestHead = await this.#github.head();
      if (latestHead.head !== stalled.head) {
        this.#s.run("DELETE FROM account_meta WHERE key='sync_job'");
        serialized = undefined;
      } else if (this.#s.num('sync_failures') >= 5 && stalled.phase === 'apply' && stalled.index < stalled.items.length) {
        // Repeated unrecoverable failure on the same blob while HEAD has not moved: quarantine that single item so sync advances.
        const stuckItem = stalled.items[stalled.index];
        if (!('deleted' in stuckItem)) {
          if (!stalled.failed.includes(stuckItem.path)) stalled.failed.push(stuckItem.path);
          this.#s.run('UPDATE doc_registry SET quarantined=1 WHERE doc_id=?', stuckItem.id);
        }
        stalled.index += 1;
        this.#s.set('sync_failures', 0);
        this.save(stalled);
        serialized = JSON.stringify(stalled);
      }
    }
    if (!serialized) {
      const wake = this.#s.num('sync_wake_generation');
      const meta = await metaProjection(this.db);
      const head = await this.#github.head();
      const hasCompleted = this.#s.meta('sync_committed_once') === '1';
      const unchanged = hasCompleted && meta.completed_commit_sha === head.head && meta.full_manifest_verified === '1' &&
        meta.parser_version === PARSER_VERSION && meta.transcript_policy === '1' && (!meta.failed_paths_json || meta.failed_paths_json === '[]');
      if (unchanged) await setProjection(this.db, { last_reconciled_at: iso(now) });
      const rebuildEpoch = !meta.completed_commit_sha && hasCompleted ? this.#s.num('push_cursor_epoch') + 1 : undefined;
      this.save({ head: head.head, historical: !meta.completed_commit_sha && !hasCompleted, rebuildEpoch,
        phase: unchanged ? 'verify_deletes' : 'tree', recursive: true,
        todo: unchanged ? [] : [{ sha: head.tree, prefix: '' }], entries: [], items: [], index: 0, after: '', graphDirty: false, failed: [], evidence: [] });
      this.#s.set('sync_job_wake', wake);
      return;
    }
    const job = JSON.parse(serialized) as SyncJob;
    if (job.phase === 'tree') {
      const node = job.todo[0];
      const tree = await this.#github.tree(node.sha, job.recursive);
      if (tree.truncated && job.recursive) {
        job.recursive = false;
      } else {
        if (tree.truncated) throw new Error('Truncated non-recursive Git tree');
        const result = treeEntries(tree, node.prefix, job.recursive);
        job.todo.shift();
        job.entries.push(...result.entries);
        job.todo.push(...result.subtrees);
        if (job.entries.length > 15_000) throw new Error('Manifest exceeds single vault bounds');
        if (!job.todo.length) job.phase = 'plan';
      }
    } else if (job.phase === 'plan') {
      const meta = await metaProjection(this.db);
      const current = await this.db.prepare('SELECT doc_id,git_blob_sha,repo_path,deleted_at FROM documents')
        .all<{doc_id:string; git_blob_sha:string; repo_path:string; deleted_at:string|null}>();
      this.invalidateFlashcards();
      await setProjection(this.db, { target_commit_sha: job.head, full_manifest_verified: '0',
        ...(job.rebuildEpoch ? { projection_epoch: String(job.rebuildEpoch), active_generation: String(job.rebuildEpoch) } : {}) });
      this.#graph = undefined;
      const old = new Map(current.results.filter(r => !r.deleted_at).map(r => [r.doc_id, r]));
      this.#s.transaction(() => {
        const existing = new Set(this.#s.all<{doc_id:string}>('SELECT doc_id FROM doc_registry WHERE last_content_rev IS NOT NULL').map(row => row.doc_id));
        const entrySizes = new Map(job.entries.map(e => [e.path, e.size]));
        const docs = this.registerManifest(job.entries, now);
        const active = new Set(docs.map(row => row.doc_id));
        job.items = [...current.results.filter(r => !r.deleted_at && !active.has(r.doc_id)).map(r => ({ id: r.doc_id, deleted: true as const })),
          ...docs.filter(r => meta.parser_version !== PARSER_VERSION || old.get(r.doc_id)?.git_blob_sha !== r.last_blob_sha ||
            old.get(r.doc_id)?.repo_path !== r.active_path)
            .map(r => {
              const size = entrySizes.get(r.active_path);
              return { id: r.doc_id, path: r.active_path, sha: r.last_blob_sha!, ...(typeof size === 'number' ? { size } : {}), historical: job.historical || existing.has(r.doc_id) };
            })];
        job.entries = [];
        job.phase = 'apply';
        this.save(job);
      });
      return;
    } else if (job.phase === 'apply') {
      for (let n = 0; n < 5 && job.index < job.items.length; n++) {
        const item = job.items[job.index];
        if ('deleted' in item) {
          await deleteProjectionDoc(this.db, item.id, now);
          job.graphDirty = true;
          job.index += 1;
          this.save(job);
          continue;
        }
        if (isPodcastTranscriptPath(item.path)) {
          await deleteProjectionDoc(this.db, item.id, now);
          job.graphDirty = true;
          job.index += 1;
          this.save(job);
          continue;
        }
        let doc: ParsedDocument | null;
        try {
          if (typeof item.size === 'number' && item.size > 512_000) {
            throw new VaultContentError('Blob exceeds 512 KB limit');
          }
          const raw = await this.#github.blob(item.sha);
          doc = await parseVaultMarkdown(item.path, raw);
        } catch (error) {
          if (!(error instanceof VaultContentError)) throw error;
          if (!job.failed.includes(item.path)) job.failed.push(item.path);
          this.#s.run('UPDATE doc_registry SET quarantined=1 WHERE doc_id=?', item.id);
          job.index += 1;
          this.save(job);
          continue;
        }
        if (!doc || doc.gitBlobSha !== item.sha) throw new Error('Git blob evidence mismatch');
        if (doc.remoteBlock.lines.length) {
          job.evidence.push({ id: item.id, blobSha: doc.gitBlobSha, block: doc.remoteBlock });
        }
        const graphDirty = await projectDocument(this.db, item.id, doc, job.head, item.historical, now);
        job.graphDirty ||= graphDirty;
        this.recordRevision(item.id, doc, now);
        job.index += 1;
        // Persist incremented cursor together with graphDirty/evidence so retries never re-target a finished item.
        this.save(job);
      }
      if (job.index >= job.items.length) job.phase = job.graphDirty ? 'graph' : 'finish';
    } else if (job.phase === 'graph') {
      this.#graph ??= await graphIndex(this.db);
      for (let i = 0; i < 3; i++) {
        const after = await projectGraphPage(this.db, this.#graph, job.after, 32);
        if (!after) { job.phase = 'finish'; break; }
        job.after = after;
      }
    } else if (job.phase === 'finish') {
      const epoch = job.rebuildEpoch ?? this.#s.num('push_cursor_epoch');
      if (job.rebuildEpoch) await restorePublications(this.#s, this.db, epoch);
      await finishProjection(this.db, job.head, now, { ready: false,
        floor: Math.max(this.#s.num('push_cursor_seq'), this.#s.num('publication_mirror_seq')) });
      await mirrorPublications(this.#s, this.db, epoch);
      if (job.rebuildEpoch) this.#s.set('push_cursor_epoch', epoch);
      await setProjection(this.db, { parser_version: PARSER_VERSION, full_manifest_verified: '1', failed_paths_json: JSON.stringify(job.failed), transcript_policy: '1' });
      this.#s.transaction(() => {
        const latest = new Map<string, SyncJob['evidence'][number]>();
        for (const item of job.evidence) if (!latest.has(item.id)) latest.set(item.id, item);
        for (const e of latest.values()) verify(e.id, job.head, { commitSha: job.head, blobSha: e.blobSha, block: e.block });
        this.#s.set('sync_committed_once', '1');
        job.phase = 'verify_deletes';
        job.after = '';
        job.items = [];
        job.evidence = [];
        this.save(job);
      });
      this.#graph = undefined;
      return;
    } else {
      // This phase also runs for an unchanged head: a local insert and deletion can cancel before any commit.
      const docs = this.#s.all<{ doc_id: string; last_blob_sha: string }>(
        "SELECT DISTINCT d.doc_id,d.last_blob_sha FROM writeback_jobs j JOIN doc_registry d ON d.doc_id=j.doc_id " +
        "WHERE j.status='applied_local' AND j.op_type='delete' AND d.doc_id>? AND d.repo_id=? " +
        "AND d.status='active' AND d.quarantined=0 AND d.last_blob_sha IS NOT NULL ORDER BY d.doc_id LIMIT 5",
        job.after, this.#env.REPO_ID);
      for (const doc of docs) {
        let raw: Uint8Array;
        try {
          raw = await this.#github.blob(doc.last_blob_sha);
        } catch (error) {
          if (!(error instanceof VaultContentError)) throw error;
          this.#s.run('UPDATE doc_registry SET quarantined=1 WHERE doc_id=?', doc.doc_id);
          job.after = doc.doc_id;
          this.save(job);
          continue;
        }
        if (await gitBlobSha(raw) !== doc.last_blob_sha) throw new Error('Git blob evidence mismatch');
        if (this.#s.num('sync_job_wake') !== this.#s.num('sync_wake_generation')) break;
        this.#s.transaction(() => verifyDeletes(doc.doc_id, job.head, doc.last_blob_sha, raw));
        job.after = doc.doc_id;
      }
      if (docs.length < 5 || this.#s.num('sync_job_wake') !== this.#s.num('sync_wake_generation')) {
        this.#s.transaction(() => {
          this.#s.set('sync_applied_wake', this.#s.num('sync_job_wake'));
          this.#s.run("DELETE FROM account_meta WHERE key='sync_job'");
        });
        return;
      }
    }
    this.save(job);
  }

  registerManifest(entries: ManifestEntry[], now: number) {
    const timestamp = iso(now);
    const repo = this.#env.REPO_ID;
    const old = this.#s.all<RegistryRow>("SELECT * FROM doc_registry WHERE repo_id=? AND status='active'", repo);
    const oldPaths = new Map(old.map(row => [row.active_path, row]));
    const paths = new Set(entries.map(row => row.path));
    if (paths.size !== entries.length) throw new Error('Duplicate manifest paths');
    const casePaths = new Set(entries.map(row => row.path.normalize('NFC').toLowerCase()));
    if (casePaths.size !== paths.size) throw new Error('Ambiguous Windows vault paths');
    const disappeared = old.filter(row => !paths.has(row.active_path));
    const additions = entries.filter(entry => !oldPaths.has(entry.path));
    for (const row of disappeared) this.#s.run("UPDATE doc_registry SET status='deleted',path_version=path_version+1,updated_at=? WHERE doc_id=?", timestamp, row.doc_id);
    for (const { path, sha } of entries) {
      const known = oldPaths.get(path);
      if (known) {
        if (known.last_blob_sha !== sha) this.#s.run('UPDATE doc_registry SET last_blob_sha=?,updated_at=? WHERE doc_id=?', sha, timestamp, known.doc_id);
        continue;
      }
      const cls = classifyPath(path)!;
      const prior = disappeared.filter(row => {
        const source = classifyPath(row.active_path);
        return row.last_blob_sha === sha && source?.column === cls.column && source.source === cls.source;
      });
      if (prior.length === 1 && additions.filter(entry => {
        const target = classifyPath(entry.path);
        return entry.sha === sha && target?.column === cls.column && target.source === cls.source;
      }).length === 1) {
        this.#s.run("UPDATE doc_registry SET renamed_from_path=active_path,active_path=?,status='active',path_version=path_version+1,updated_at=? WHERE doc_id=?",
          path, timestamp, prior[0].doc_id);
      } else {
        this.#s.run("INSERT INTO doc_registry(doc_id,repo_id,active_path,status,last_blob_sha,last_content_rev,renamed_from_path,path_version,created_at,updated_at) VALUES (?,?,?,'active',?,NULL,NULL,1,?,?)", ulid(now), repo, path, sha, timestamp, timestamp);
      }
    }
    return this.#s.all<RegistryRow>("SELECT * FROM doc_registry WHERE repo_id=? AND status='active' ORDER BY active_path", repo);
  }
  recordRevision(id: string, doc: ParsedDocument, now: number) {
    this.#s.run('UPDATE doc_registry SET last_blob_sha=?,last_content_rev=?,quarantined=0,updated_at=? WHERE doc_id=?',
      doc.gitBlobSha, doc.contentRev, iso(now), id);
  }
}
