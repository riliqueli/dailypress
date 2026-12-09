import {
  App,
  FileSystemAdapter,
  MarkdownView,
  Notice,
  Platform,
  Plugin,
  PluginSettingTab,
  Setting,
  requestUrl,
} from 'obsidian';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  applyManagedPatch,
  bytesEqual,
  isSafeVaultRepoPath,
  sha256Hex,
  WRITEBACK_INTENT_DIVERGED,
  type WritebackAckRequest,
  type WritebackLeaseJob,
  type WritebackLeaseResponse,
} from '@daily-reader/contract';
import { recoverWriteIntent, writeWithIntent, type WriteIntent } from './writeIntent.ts';

interface PluginSettings {
  serverOrigin: string;
  expectedRepoId: string;
  expectedRepoRef: string;
  deviceName: string;
  agentToken: string;
  pairedOrigin: string;
  writerEpoch: number;
  pollMinutes: number;
  dryRun: boolean;
  pendingAckJournal: Record<string, WritebackAckRequest>;
  writeIntents: Record<string, WriteIntent>;
}

const DEFAULT_SETTINGS: PluginSettings = {
  serverOrigin: '',
  expectedRepoId: '',
  expectedRepoRef: 'refs/heads/main',
  deviceName: 'Windows Obsidian W1',
  agentToken: '',
  pairedOrigin: '',
  writerEpoch: 0,
  pollMinutes: 5,
  dryRun: false,
  pendingAckJournal: {},
  writeIntents: {},
};

function safeRepoPath(path: string): boolean {
  return isSafeVaultRepoPath(path) && !/[:\u0000-\u001f]/.test(path) &&
    !path.split('/').some(part => !part || part === '.' || /[ .]$/.test(part));
}

function trustedOrigin(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error('请先在插件设置中填写自托管 DailyPress Cloudflare Worker 地址（HTTPS）。');
  }
  const url = new URL(trimmed);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || (local && url.protocol === 'http:')) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('请输入 HTTPS 服务源，本机调试可使用回环 HTTP。');
  }
  return url.origin;
}

const AGENT_TOKEN_STORAGE_KEY = 'dailypress_w1_agent_token_v1';

async function readVerifiedVaultFile(adapter: FileSystemAdapter, path: string): Promise<{ resolved: string; ino: number; bytes: Uint8Array } | null> {
  const root = await realpath(adapter.getBasePath());
  const target = resolve(root, path);
  const inside = relative(root, target);
  if (!inside || isAbsolute(inside) || inside === '..' || /^\.\.[\\/]/.test(inside)) return null;

  let current = root;
  const segments = path.split('/');
  let leafStat: Awaited<ReturnType<typeof lstat>> | null = null;
  for (let i = 0; i < segments.length; i++) {
    current = resolve(current, segments[i]);
    const stat = await lstat(current);
    if (stat.isSymbolicLink() || (i === segments.length - 1 ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) {
      return null;
    }
    if (i === segments.length - 1) leafStat = stat;
  }
  if (!leafStat) return null;
  const resolved = await realpath(target);
  if (target.toLowerCase() !== resolved.toLowerCase()) return null;
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await open(resolved, openFlags);
  try {
    const fstat = await handle.stat();
    if (!fstat.isFile() || fstat.nlink !== 1 || fstat.dev !== leafStat.dev || fstat.ino !== leafStat.ino) return null;
    const buf = await handle.readFile();
    return { resolved, ino: Number(fstat.ino), bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
  } finally {
    await handle.close();
  }
}

async function writeVerifiedVaultFile(
  adapter: FileSystemAdapter,
  path: string,
  expectedOrigBytes: Uint8Array,
  nextBytes: Uint8Array,
): Promise<boolean> {
  const root = await realpath(adapter.getBasePath());
  const target = resolve(root, path);
  const inside = relative(root, target);
  if (!inside || isAbsolute(inside) || inside === '..' || /^\.\.[\\/]/.test(inside)) return false;

  let current = root;
  const segments = path.split('/');
  let leafStat: Awaited<ReturnType<typeof lstat>> | null = null;
  for (let i = 0; i < segments.length; i++) {
    current = resolve(current, segments[i]);
    const stat = await lstat(current);
    if (stat.isSymbolicLink() || (i === segments.length - 1 ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) {
      return false;
    }
    if (i === segments.length - 1) leafStat = stat;
  }
  if (!leafStat) return false;
  const resolved = await realpath(target);
  if (target.toLowerCase() !== resolved.toLowerCase()) return false;

  // Verify original bytes via no-follow read handle matching validated dev/ino
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const readHandle = await open(resolved, openFlags);
  try {
    const fstat = await readHandle.stat();
    if (!fstat.isFile() || fstat.nlink !== 1 || fstat.dev !== leafStat.dev || fstat.ino !== leafStat.ino) return false;
    const diskBuf = await readHandle.readFile();
    const diskBytes = new Uint8Array(diskBuf.buffer, diskBuf.byteOffset, diskBuf.byteLength);
    if (!bytesEqual(diskBytes, expectedOrigBytes)) return false;
  } finally {
    await readHandle.close();
  }

  // Crash-safe atomic write via exclusive sibling temp file + full write loop + fsync + re-verify + rename
  const tmpPath = resolve(dirname(resolved), `.dailypress-${randomBytes(8).toString('hex')}.tmp`);
  let tmpCreated = false;
  try {
    const tmpHandle = await open(tmpPath, 'wx', 0o600);
    tmpCreated = true;
    try {
      let offset = 0;
      while (offset < nextBytes.byteLength) {
        const { bytesWritten } = await tmpHandle.write(nextBytes, offset, nextBytes.byteLength - offset, offset);
        if (bytesWritten <= 0) throw new Error('Short write to temp file');
        offset += bytesWritten;
      }
      await tmpHandle.sync();
    } finally {
      await tmpHandle.close();
    }

    // Re-check target identity immediately before atomic replace
    const checkStat = await lstat(resolved);
    if (
      checkStat.isSymbolicLink() ||
      !checkStat.isFile() ||
      checkStat.nlink !== 1 ||
      checkStat.dev !== leafStat.dev ||
      checkStat.ino !== leafStat.ino ||
      checkStat.size !== leafStat.size ||
      checkStat.mtimeMs !== leafStat.mtimeMs
    ) {
      return false;
    }
    await rename(tmpPath, resolved);
    tmpCreated = false;
    return true;
  } finally {
    if (tmpCreated) {
      await unlink(tmpPath).catch(() => undefined);
    }
  }
}

export default class DailyPressWritebackPlugin extends Plugin {
  settings: PluginSettings = { ...DEFAULT_SETTINGS };
  statusBarEl: HTMLElement | null = null;
  private polling = false;
  private pairing = false;
  private settingsSave = Promise.resolve();
  private intervalId: number | null = null;

  async onload() {
    await this.loadSettings();

    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass('mod-clickable');
    this.statusBarEl.onClickEvent(() => {
      this.syncOnce(true).catch(() => undefined);
    });

    this.addSettingTab(new DailyPressSettingTab(this.app, this));
    this.addCommand({
      id: 'dailypress-sync-writeback',
      name: '立即拉取 DailyPress 批注并安全写回原笔记',
      callback: () => {
        this.syncOnce(true).catch(() => undefined);
      },
    });

    if (!this.isAllowedWindowsHost()) {
      this.setStatus('DailyPress: 仅限主力 Windows 启用');
      return;
    }

    this.setStatus(this.settings.agentToken ? 'DailyPress: 已就绪' : 'DailyPress: 待配对');
    this.scheduleTimer();
    if (this.settings.agentToken) {
      window.setTimeout(() => this.syncOnce(false).catch(() => undefined), 5000);
    }
  }

  onunload() {
    if (this.intervalId !== null) window.clearInterval(this.intervalId);
  }

  isAllowedWindowsHost(): boolean {
    return Platform.isDesktopApp && typeof process !== 'undefined' && process.platform === 'win32';
  }

  scheduleTimer() {
    if (this.intervalId !== null) window.clearInterval(this.intervalId);
    const ms = Math.max(1, this.settings.pollMinutes) * 60_000;
    this.intervalId = this.registerInterval(
      window.setInterval(() => {
        this.syncOnce(false).catch(() => undefined);
      }, ms)
    );
  }

  setStatus(text: string) {
    if (this.statusBarEl) this.statusBarEl.setText(text);
  }

  private readVaultExternalToken(): string {
    try {
      const val = (this.app as unknown as { loadLocalStorage?: (k: string) => unknown }).loadLocalStorage?.(AGENT_TOKEN_STORAGE_KEY);
      return typeof val === 'string' ? val : '';
    } catch {
      return '';
    }
  }

  private writeVaultExternalToken(token: string): boolean {
    try {
      const api = this.app as unknown as {
        saveLocalStorage?: (k: string, v: string | null) => void;
        loadLocalStorage?: (k: string) => unknown;
      };
      if (typeof api.saveLocalStorage !== 'function' || typeof api.loadLocalStorage !== 'function') {
        return false;
      }
      api.saveLocalStorage(AGENT_TOKEN_STORAGE_KEY, token || null);
      const readBack = api.loadLocalStorage(AGENT_TOKEN_STORAGE_KEY);
      return token ? readBack === token : !readBack;
    } catch {
      return false;
    }
  }

  async loadSettings() {
    const raw = (await this.loadData()) as Partial<PluginSettings> | null;
    const legacyVaultToken = typeof raw?.agentToken === 'string' ? raw.agentToken : '';
    this.settings = Object.assign({}, DEFAULT_SETTINGS, raw || {});
    this.settings.pendingAckJournal = { ...this.settings.pendingAckJournal };
    this.settings.writeIntents = { ...this.settings.writeIntents };
    // Prefer vault-external localStorage (Obsidian >= 1.8.7) so agentToken never sits in Git-tracked data.json.
    const externalToken = this.readVaultExternalToken();
    if (externalToken) {
      this.settings.agentToken = externalToken;
      if (legacyVaultToken) {
        // Always scrub any leftover legacy token from data.json
        await this.saveSettings();
      }
    } else if (legacyVaultToken) {
      // One-time migration: only scrub data.json once external storage write is verified
      if (this.writeVaultExternalToken(legacyVaultToken)) {
        await this.saveSettings();
      } else {
        new Notice('DailyPress: 当前 Obsidian 版本不支持 Vault 外安全存储（需 >= 1.8.7），暂保留原配对。');
      }
    }
  }

  saveSettings() {
    const persistedExternally = this.writeVaultExternalToken(this.settings.agentToken);
    if (this.settings.agentToken && !persistedExternally) {
      new Notice('DailyPress: 无法写入 Vault 外安全存储（需 Obsidian >= 1.8.7），已拒绝将令牌写入 data.json。');
    }
    const snapshot = structuredClone(this.settings);
    snapshot.agentToken = ''; // Strictly never persist bearer token inside vault-resident data.json
    const saved = this.settingsSave.then(() => this.saveData(snapshot));
    this.settingsSave = saved.catch(() => undefined);
    return saved;
  }

  beginPairing() {
    if (this.polling || this.pairing || Object.keys(this.settings.pendingAckJournal).length ||
        Object.keys(this.settings.writeIntents).length) return false;
    this.pairing = true;
    return true;
  }

  endPairing() {
    this.pairing = false;
  }

  private async apiPost<T>(endpoint: string, body: unknown, auth = true): Promise<T> {
    const base = trustedOrigin(this.settings.serverOrigin);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (auth) {
      if (!this.settings.agentToken || base !== this.settings.pairedOrigin) {
        throw new Error('当前服务尚未完成 W1 配对，请重新配对。');
      }
      headers.Authorization = `Bearer ${this.settings.agentToken}`;
    }
    const res = await requestUrl({
      url: `${base}${endpoint}`,
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      throw: false,
    });
    let parsed;
    try { parsed = res.json; } catch { parsed = null; }
    if (res.status < 200 || res.status >= 300) {
      const code = parsed?.code || `HTTP_${res.status}`;
      const msg = parsed?.message || `Request failed (${res.status})`;
      throw Object.assign(new Error(`${code}: ${msg}`), { code, status: res.status });
    }
    return parsed as T;
  }

  private isFileOpenInEditor(repoPath: string): boolean {
    const leaves = this.app.workspace.getLeavesOfType('markdown');
    for (const leaf of leaves) {
      const view = leaf.view;
      if (view instanceof MarkdownView && view.file && view.file.path === repoPath) {
        return true;
      }
    }
    return false;
  }

  private async readIntentSha(intent: WriteIntent): Promise<string | null> {
    if (intent.origin !== this.settings.pairedOrigin || intent.origin !== trustedOrigin(this.settings.serverOrigin) ||
        intent.ack.writerEpoch !== this.settings.writerEpoch) {
      throw new Error('待恢复的写回不属于当前配对，请恢复原服务设置。');
    }
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter) || !safeRepoPath(intent.repoPath)) return null;
    try {
      const verified = await readVerifiedVaultFile(adapter, intent.repoPath);
      if (!verified) return null;
      return await sha256Hex(verified.bytes);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  private async journalAck(ack: WritebackAckRequest) {
    this.settings.pendingAckJournal[ack.jobId] = ack;
    delete this.settings.writeIntents[ack.jobId];
    await this.saveSettings();
  }

  private async recoverWriteIntents() {
    for (const intent of Object.values(this.settings.writeIntents)) {
      await this.journalAck(recoverWriteIntent(intent, await this.readIntentSha(intent)));
    }
  }

  private async flushPendingAcks() {
    const keys = Object.keys(this.settings.pendingAckJournal);
    if (keys.length) await this.saveSettings();
    for (const key of keys) {
      const ack = this.settings.pendingAckJournal[key];
      try {
        await this.apiPost('/v1/agent/outbox/ack', ack, true);
        delete this.settings.pendingAckJournal[key];
        await this.saveSettings();
      } catch (err: any) {
        if (ack.outcome === 'applied_local' || (ack.outcome === 'blocked' && ack.errorCode === WRITEBACK_INTENT_DIVERGED) ||
            (err?.status !== 400 && err?.status !== 409)) throw err;
        // The server can reject a stale attempt that never wrote to disk.
        delete this.settings.pendingAckJournal[key];
        await this.saveSettings();
      }
    }
  }

  async syncOnce(manual: boolean) {
    if (!this.isAllowedWindowsHost()) {
      if (manual) new Notice('DailyPress W1 写回仅允许在主力 Windows 桌面端运行。');
      return;
    }
    if (!this.settings.agentToken || this.settings.writerEpoch < 1) {
      if (manual) new Notice('请先在 DailyPress 插件设置中完成 6 位数字配对。');
      return;
    }
    if (this.polling || this.pairing) return;
    this.polling = true;
    this.setStatus('DailyPress: 同步中…');

    try {
      await this.recoverWriteIntents();
      await this.flushPendingAcks();
      if (this.settings.dryRun) {
        this.setStatus('DailyPress: 写回已暂停');
        if (manual) new Notice('写回暂停，未领取作业。');
        return;
      }

      let appliedCount = 0;
      let conflictCount = 0;

      // Claim only the next job so an interruption cannot strand unstarted jobs from the same batch.
      for (let i = 0; i < 5 && !this.settings.dryRun; i++) {
        const leaseRes = await this.apiPost<WritebackLeaseResponse>('/v1/agent/outbox/lease', {
          writerEpoch: this.settings.writerEpoch,
          maxJobs: 1,
        });
        if (!leaseRes.productionWriteEnabled) {
          this.setStatus(`DailyPress: 写回暂闭 (${leaseRes.disabledReason ?? 'gate'})`);
          if (manual) new Notice(`服务端生产写回闸门当前关闭：${leaseRes.disabledReason ?? '等待消费端过滤就绪'}`);
          return;
        }
        if (leaseRes.writerEpoch !== this.settings.writerEpoch) throw new Error('写回实例代际已变更，请重新配对。');
        const job = leaseRes.jobs[0];
        if (!job) {
          if (i === 0) {
            this.setStatus('DailyPress: 已同步 (0 待写回)');
            if (manual) new Notice('DailyPress：暂无待写回原笔记的批注。');
            return;
          }
          break;
        }
        const ack = await this.executeJob(job);
        await this.journalAck(ack);
        await this.apiPost('/v1/agent/outbox/ack', ack, true);
        delete this.settings.pendingAckJournal[job.jobId];
        await this.saveSettings();

        if (ack.outcome === 'applied_local') appliedCount++;
        if (ack.outcome === 'conflict') conflictCount++;
      }

      this.setStatus(
        conflictCount > 0
          ? `DailyPress: ${conflictCount} 处冲突待处理`
          : `DailyPress: 已写回 ${appliedCount} 条`
      );
      if (manual || appliedCount > 0 || conflictCount > 0) {
        new Notice(`DailyPress 写回完成：成功 ${appliedCount} 条，冲突 ${conflictCount} 条。`);
      }
    } catch (err: any) {
      this.setStatus('DailyPress: 同步异常');
      if (manual) new Notice(`DailyPress 写回异常：${err?.message || err}`);
    } finally {
      this.polling = false;
    }
  }

  private async executeJob(job: WritebackLeaseJob): Promise<WritebackAckRequest> {
    const baseAck = {
      writerEpoch: job.writerEpoch,
      leaseToken: job.leaseToken,
      jobId: job.jobId,
      targetRev: job.targetRev,
    };

    // 1) 严格路径与仓库白名单核验（禁止越界/冲突副本/未配置仓库/跨仓库写回）
    const expectedRepoId = this.settings.expectedRepoId.trim();
    const expectedRepoRef = this.settings.expectedRepoRef.trim() || 'refs/heads/main';
    if (!expectedRepoId || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(expectedRepoId) ||
        !safeRepoPath(job.repoPath) || job.repoId !== expectedRepoId || job.repoRef !== expectedRepoRef) {
      return {
        ...baseAck,
        outcome: 'blocked',
        errorCode: 'WRITEBACK_PATH_REJECTED',
        detail: !expectedRepoId
          ? 'Expected GitHub repository (owner/repo) is not configured in plugin settings.'
          : `Unsafe repoPath or mismatched repo: ${job.repoId}@${job.repoRef}:${job.repoPath}`,
      };
    }

    // 2) 若文件当前正打开在编辑器中，延后重试，绝不与未保存缓冲打架
    if (this.isFileOpenInEditor(job.repoPath)) {
      return {
        ...baseAck,
        outcome: 'retryable',
        errorCode: 'FILE_OPEN_IN_EDITOR',
        detail: 'Target note is currently open in Obsidian editor; deferred safely.',
      };
    }

    const exists = await this.app.vault.adapter.exists(job.repoPath);
    if (!exists) {
      return {
        ...baseAck,
        outcome: 'blocked',
        errorCode: 'LOCAL_FILE_MISSING',
        detail: `Local file does not exist: ${job.repoPath}`,
      };
    }

    // 3) 以打开的文件描述符读取磁盘原始字节，校验无符号链接/硬链接且不改动 EOL/BOM
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) {
      return { ...baseAck, outcome: 'blocked', errorCode: 'WRITEBACK_PATH_REJECTED' };
    }
    const verifiedOrig = await readVerifiedVaultFile(adapter, job.repoPath).catch(() => null);
    if (!verifiedOrig) {
      return { ...baseAck, outcome: 'blocked', errorCode: 'WRITEBACK_PATH_REJECTED' };
    }
    const origBytes = verifiedOrig.bytes;
    const origSha = await sha256Hex(origBytes);

    const requireGeminiLf = job.repoPath.includes('Gemini_深度研读与补充/');
    const patchOp =
      job.opType === 'insert'
        ? { type: 'insert' as const, id: job.annotationId, desiredLineText: job.desiredLineText!, requireGeminiLf }
        : job.opType === 'update'
          ? {
              type: 'update' as const,
              id: job.annotationId,
              expectedLineContentHash: job.expectedContentHash!,
              desiredLineText: job.desiredLineText!,
              requireGeminiLf,
            }
          : {
              type: 'delete' as const,
              id: job.annotationId,
              expectedLineContentHash: job.expectedContentHash,
              requireGeminiLf,
            };

    const result = await applyManagedPatch(origBytes, patchOp);
    if (!result.ok) {
      if (result.outcome === 'conflict') {
        const obsHash = result.conflictLocalLineBytes ? await sha256Hex(result.conflictLocalLineBytes) : null;
        if (result.conflictLocalLine != null && (!obsHash || result.conflictLocalLine.length > 24_000)) {
          return { ...baseAck, outcome: 'blocked', errorCode: result.errorCode };
        }
        return {
          ...baseAck,
          outcome: 'conflict',
          conflictLocalLine: result.conflictLocalLine ?? null,
          observedLocalLineByteHash: obsHash,
          localFileSha256: origSha,
          errorCode: result.errorCode,
        };
      }
      return {
        ...baseAck,
        outcome: 'blocked',
        errorCode: result.errorCode,
        detail: result.detail,
      };
    }

    if (this.settings.dryRun) {
      return {
        ...baseAck,
        outcome: 'retryable',
        errorCode: 'DRY_RUN_ENABLED',
        detail: 'Dry-run verified byte patch cleanly without modifying disk.',
      };
    }

    // 4) 写入前二次核对磁盘原字节未在期间发生变化
    const verifiedCheck = await readVerifiedVaultFile(adapter, job.repoPath).catch(() => null);
    if (!verifiedCheck) {
      return { ...baseAck, outcome: 'blocked', errorCode: 'WRITEBACK_PATH_REJECTED' };
    }
    if (this.isFileOpenInEditor(job.repoPath) || !bytesEqual(verifiedCheck.bytes, origBytes)) {
      return {
        ...baseAck,
        outcome: 'retryable',
        errorCode: 'CONCURRENT_DISK_CHANGE',
        detail: 'File changed on disk before write; deferred to next cycle.',
      };
    }

    if (job.writerEpoch !== this.settings.writerEpoch || trustedOrigin(this.settings.serverOrigin) !== this.settings.pairedOrigin ||
        !Number.isFinite(Date.parse(job.leaseExpiresAt)) || Date.parse(job.leaseExpiresAt) <= Date.now()) {
      return { ...baseAck, outcome: 'retryable', errorCode: 'WRITEBACK_LEASE_EXPIRED' };
    }

    const [expectedAfterSha256, lineByteHash, lineContentHash] = await Promise.all([
      result.noop ? origSha : sha256Hex(result.nextBytes),
      result.appliedLineBytes ? sha256Hex(result.appliedLineBytes) : null,
      result.appliedLineNoEol ? sha256Hex(result.appliedLineNoEol) : null,
    ]);
    const intent: WriteIntent = {
      repoPath: job.repoPath,
      origin: this.settings.pairedOrigin,
      beforeSha256: origSha,
      expectedAfterSha256,
      ack: { ...baseAck, outcome: 'applied_local', localLineByteHash: lineByteHash, localLineContentHash: lineContentHash,
        localFileSha256: expectedAfterSha256, blockEol: result.blockEol, eofFlag: result.eofFlag },
    };
    if (result.noop) {
      return await this.readIntentSha(intent) === origSha ? intent.ack :
        { ...baseAck, outcome: 'retryable', errorCode: 'CONCURRENT_DISK_CHANGE' };
    }

    return writeWithIntent(intent, async pending => {
      this.settings.writeIntents[job.jobId] = pending;
      await this.saveSettings();
    }, async () => {
      if (this.settings.dryRun || this.isFileOpenInEditor(job.repoPath) ||
          trustedOrigin(this.settings.serverOrigin) !== intent.origin || Date.parse(job.leaseExpiresAt) <= Date.now()) return false;
      return writeVerifiedVaultFile(adapter, job.repoPath, origBytes, result.nextBytes);
    }, () => this.readIntentSha(intent));
  }
}

class DailyPressSettingTab extends PluginSettingTab {
  plugin: DailyPressWritebackPlugin;
  private pairCodeText = '';

  constructor(app: App, plugin: DailyPressWritebackPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('h2', { text: 'DailyPress W1 原笔记安全写回设置' });

    new Setting(containerEl)
      .setName('云端服务地址')
      .setDesc('你的自托管 DailyPress Cloudflare Worker 域名（如 https://dailypress.example.workers.dev）')
      .addText((t) =>
        t
          .setPlaceholder('https://your-dailypress.workers.dev')
          .setValue(this.plugin.settings.serverOrigin)
          .onChange(async (v) => {
            this.plugin.settings.serverOrigin = v.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('绑定的 GitHub 仓库（owner/repo）')
      .setDesc('必须与 Worker 环境变量 REPO_ID 完全一致，否则拒绝所有写回任务')
      .addText((t) =>
        t
          .setPlaceholder('your-github-username/your-obsidian-vault')
          .setValue(this.plugin.settings.expectedRepoId)
          .onChange(async (v) => {
            this.plugin.settings.expectedRepoId = v.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('绑定的 Git 分支引用')
      .setDesc('默认 refs/heads/main，仅接受该分支的写回作业')
      .addText((t) =>
        t
          .setPlaceholder('refs/heads/main')
          .setValue(this.plugin.settings.expectedRepoRef)
          .onChange(async (v) => {
            this.plugin.settings.expectedRepoRef = v.trim() || 'refs/heads/main';
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('6 位数字配对（agent_writeback 作用域）')
      .setDesc(
        this.plugin.settings.agentToken
          ? `已配对（writerEpoch = ${this.plugin.settings.writerEpoch}）。重新配对将自动吊销旧实例。`
          : '点击获取 6 位配对码，并在 DailyPress 网页端「设置 → 批准配对（选择 Windows Obsidian 写回插件）」输入。'
      )
      .addButton((btn) =>
        btn.setButtonText('发起 6 位配对').setCta().onClick(async () => {
          await this.startAgentPairing();
        })
      );

    if (this.pairCodeText) {
      containerEl.createEl('p', {
        text: `当前配对码（5 分钟有效）：${this.pairCodeText}`,
        cls: 'setting-item-description',
      });
    }

    new Setting(containerEl)
      .setName('轮询间隔（分钟）')
      .setDesc('默认 5 分钟（约 288 次/天，占 Cloudflare 免费额度 0.29%）')
      .addSlider((s) =>
        s
          .setLimits(1, 30, 1)
          .setValue(this.plugin.settings.pollMinutes)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.pollMinutes = v;
            await this.plugin.saveSettings();
            this.plugin.scheduleTimer();
          })
      );

    new Setting(containerEl)
      .setName('暂停自动写回')
      .setDesc('暂停时仍会重试已落盘的 ACK，暂不领取新作业')
      .addToggle((t) =>
        t.setValue(this.plugin.settings.dryRun).onChange(async (v) => {
          this.plugin.settings.dryRun = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName('立即手动拉取写回')
      .addButton((b) =>
        b.setButtonText('立即同步').onClick(() => {
          this.plugin.syncOnce(true).catch(() => undefined);
        })
      );
  }

  private async startAgentPairing() {
    if (!this.plugin.beginPairing()) {
      new Notice('仍有待确认的写回，请先同步回执。');
      return;
    }
    try {
      const base = trustedOrigin(this.plugin.settings.serverOrigin);
      const startRes = await requestUrl({
        url: `${base}/v1/auth/device-code/start`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceName: this.plugin.settings.deviceName || 'Windows Obsidian W1',
          scope: 'agent_writeback',
        }),
      });
      const { code, pollToken, pollSecret } = startRes.json as {
        code: string;
        pollToken: string;
        pollSecret: string;
      };
      this.pairCodeText = code;
      this.display();
      new Notice(`DailyPress W1 配对码：${code}（请在网页端设置中选「写回插件」批准）`, 12000);

      for (let i = 0; i < 100; i++) {
        await new Promise((r) => window.setTimeout(r, 3000));
        const pollRes = await requestUrl({
          url: `${base}/v1/auth/device-code/poll`,
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pollToken, pollSecret }),
          throw: false,
        });
        if (pollRes.status !== 200) continue;
        const data = pollRes.json as { status: string; token?: string; writerEpoch?: number };
        if (data.status === 'approved' && data.token && data.writerEpoch) {
          if (trustedOrigin(this.plugin.settings.serverOrigin) !== base) {
            throw new Error('服务地址已变更，或仍有待确认的写回，请先处理后重新配对。');
          }
          this.plugin.settings.agentToken = data.token;
          this.plugin.settings.pairedOrigin = base;
          this.plugin.settings.writerEpoch = data.writerEpoch;
          await this.plugin.saveSettings();
          this.pairCodeText = '';
          this.plugin.setStatus('DailyPress: 配对成功');
          this.display();
          new Notice(`DailyPress W1 配对成功！（writerEpoch = ${data.writerEpoch}）`);
          return;
        }
      }
      new Notice('DailyPress 配对超时，请重试。');
    } catch (err: any) {
      new Notice(`发起配对失败：${err?.message || err}`);
    } finally {
      this.plugin.endPairing();
    }
  }
}
