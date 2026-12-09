import type { ClientOpEnvelope, DocumentDetail, EditionsResponse } from '@daily-reader/contract';
import type { AccountSnapshot } from './api.ts';

const DB_NAME = 'dailypress-offline-v1';
const DB_VERSION = 1;
const STORE_KV = 'kv';
const STORE_DOCS = 'docs';
const STORE_OUTBOX = 'outbox';
const MAX_CACHED_DOCS = 80;
export const OFFLINE_SESSION_KEY = 'dp_offline_session';
const REJECTED_OPS_KEY = 'dp_rejected_ops_v1';
const OFFLINE_LOCKED = 'signed-out';

export interface RejectedOpRecord {
  op: ClientOpEnvelope;
  reason: string;
  savedAt: string;
}
const session = () => localStorage.getItem(OFFLINE_SESSION_KEY);
const sessionIsCurrent = (previous: string | null) => previous === session() && previous !== OFFLINE_LOCKED;

interface CachedDocEntry {
  docId: string;
  cachedAt: number;
  detail: DocumentDetail;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_KV)) db.createObjectStore(STORE_KV);
      if (!db.objectStoreNames.contains(STORE_DOCS)) {
        const s = db.createObjectStore(STORE_DOCS, { keyPath: 'docId' });
        s.createIndex('cachedAt', 'cachedAt');
      }
      if (!db.objectStoreNames.contains(STORE_OUTBOX)) {
        db.createObjectStore(STORE_OUTBOX, { keyPath: 'opId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function withStore<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  const previous = session();
  const db = await openDb();
  if (!sessionIsCurrent(previous)) {
    db.close();
    throw new Error('Offline session changed');
  }
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const req = fn(tx.objectStore(storeName));
    tx.oncomplete = () => {
      db.close();
      if (sessionIsCurrent(previous)) resolve(req.result);
      else reject(new Error('Offline session changed'));
    };
    tx.onabort = () => { db.close(); reject(tx.error); };
  });
}

export const localStore = {
  session,
  isSessionCurrent: sessionIsCurrent,
  isLocked: () => session() === OFFLINE_LOCKED,
  startSession() {
    if (!session() || session() === OFFLINE_LOCKED) {
      localStorage.setItem(OFFLINE_SESSION_KEY, Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join(''));
    }
  },
  lockSession() { localStorage.setItem(OFFLINE_SESSION_KEY, OFFLINE_LOCKED); },
  async saveEditions(data: EditionsResponse): Promise<void> {
    try {
      await withStore(STORE_KV, 'readwrite', (s) => s.put(data, 'latest_editions'));
    } catch {
      // ignore quota/private mode errors
    }
  },

  async loadEditions(): Promise<EditionsResponse | null> {
    try {
      return (await withStore<EditionsResponse | undefined>(STORE_KV, 'readonly', (s) => s.get('latest_editions'))) ?? null;
    } catch {
      return null;
    }
  },

  async saveSnapshot(snap: AccountSnapshot): Promise<void> {
    try {
      await withStore(STORE_KV, 'readwrite', (s) => s.put(snap, 'account_snapshot'));
    } catch {
      // ignore
    }
  },

  async loadSnapshot(): Promise<AccountSnapshot | null> {
    try {
      return (await withStore<AccountSnapshot | undefined>(STORE_KV, 'readonly', (s) => s.get('account_snapshot'))) ?? null;
    } catch {
      return null;
    }
  },

  async cacheDoc(detail: DocumentDetail, previous = session()): Promise<void> {
    try {
      const db = await openDb();
      if (!sessionIsCurrent(previous)) {
        db.close();
        return;
      }
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_DOCS, 'readwrite');
        const store = tx.objectStore(STORE_DOCS);
        store.put({ docId: detail.docId, cachedAt: Date.now(), detail } satisfies CachedDocEntry);
        const countReq = store.count();
        countReq.onsuccess = () => {
          if (countReq.result > MAX_CACHED_DOCS) {
            const idx = store.index('cachedAt');
            const toTrim = countReq.result - MAX_CACHED_DOCS;
            let trimmed = 0;
            idx.openCursor().onsuccess = (ev) => {
              const cursor = (ev.target as IDBRequest<IDBCursorWithValue | null>).result;
              if (cursor && trimmed < toTrim) {
                cursor.delete();
                trimmed++;
                cursor.continue();
              }
            };
          }
        };
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      });
    } catch {
      // ignore
    }
  },

  async getCachedDoc(docId: string): Promise<DocumentDetail | null> {
    try {
      const entry = await withStore<CachedDocEntry | undefined>(STORE_DOCS, 'readonly', (s) => s.get(docId));
      return entry?.detail ?? null;
    } catch {
      return null;
    }
  },

  async enqueueOp(op: ClientOpEnvelope): Promise<void> {
    await withStore(STORE_OUTBOX, 'readwrite', (s) => s.put(op));
  },

  async listQueuedOps(): Promise<ClientOpEnvelope[]> {
    try {
      const ops = await withStore<ClientOpEnvelope[]>(STORE_OUTBOX, 'readonly', (s) => s.getAll());
      return ops.sort((a, b) => a.opId.localeCompare(b.opId));
    } catch {
      return [];
    }
  },

  async removeQueuedOps(opIds: string[]): Promise<void> {
    if (opIds.length === 0) return;
    try {
      const db = await openDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_OUTBOX, 'readwrite');
        const store = tx.objectStore(STORE_OUTBOX);
        for (const id of opIds) store.delete(id);
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      });
    } catch {
      // ignore
    }
  },

  saveRejectedOp(op: ClientOpEnvelope, reason: string): boolean {
    try {
      const raw = localStorage.getItem(REJECTED_OPS_KEY);
      const list = raw ? (JSON.parse(raw) as RejectedOpRecord[]) : [];
      const next = [
        ...list.filter((item) => item?.op?.opId !== op.opId),
        { op, reason, savedAt: new Date().toISOString() },
      ].slice(-50);
      localStorage.setItem(REJECTED_OPS_KEY, JSON.stringify(next));
      return true;
    } catch {
      return false;
    }
  },

  async wipeSessionCacheKeepOutbox(): Promise<void> {
    const db = await openDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([STORE_KV, STORE_DOCS], 'readwrite');
        tx.objectStore(STORE_KV).clear();
        tx.objectStore(STORE_DOCS).clear();
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  },

  async wipeAllPrivateData(): Promise<void> {
    const db = await openDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([STORE_KV, STORE_DOCS, STORE_OUTBOX], 'readwrite');
        tx.objectStore(STORE_KV).clear();
        tx.objectStore(STORE_DOCS).clear();
        tx.objectStore(STORE_OUTBOX).clear();
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  },
};
