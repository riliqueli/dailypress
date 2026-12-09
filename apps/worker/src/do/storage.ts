import type { SyncChangeItem } from '@daily-reader/contract';
import { iso } from '../core.ts';
import { REVIEW_SCHEMA } from './reviewSchema.ts';

export const ACCOUNT_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS account_meta (key TEXT PRIMARY KEY,value TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS doc_registry (doc_id TEXT PRIMARY KEY,repo_id TEXT NOT NULL,active_path TEXT NOT NULL,status TEXT NOT NULL,last_blob_sha TEXT,last_content_rev TEXT,renamed_from_path TEXT,path_version INTEGER NOT NULL,quarantined INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL)",
  "CREATE UNIQUE INDEX IF NOT EXISTS active_doc_paths ON doc_registry(repo_id,active_path) WHERE status='active'",
  "CREATE TABLE IF NOT EXISTS auth_devices (id TEXT PRIMARY KEY,name TEXT NOT NULL,scope TEXT NOT NULL,nonce TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,revoked_at INTEGER,writer_epoch INTEGER)",
  "CREATE TABLE IF NOT EXISTS pairing_codes (id TEXT PRIMARY KEY,code_hash TEXT NOT NULL,name TEXT NOT NULL,scope TEXT NOT NULL,expires_at INTEGER NOT NULL,approved INTEGER NOT NULL DEFAULT 0,poll_hash TEXT NOT NULL,consumed INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS rate_buckets (key TEXT PRIMARY KEY,bucket INTEGER NOT NULL,count INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS read_state (doc_id TEXT PRIMARY KEY,is_read INTEGER NOT NULL DEFAULT 0,read_at TEXT,read_rev INTEGER NOT NULL DEFAULT 0,bookmarked INTEGER NOT NULL DEFAULT 0,bookmark_rev INTEGER NOT NULL DEFAULT 0,paragraph_index INTEGER NOT NULL DEFAULT 0,position_content_rev TEXT,position_rev INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL,seq INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS annotations (id TEXT PRIMARY KEY,doc_id TEXT NOT NULL,kind TEXT NOT NULL,anchor_json TEXT,note_text TEXT NOT NULL,rev INTEGER NOT NULL,deleted_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,seq INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS op_receipts (device_id TEXT NOT NULL,op_id TEXT NOT NULL,req_hash TEXT NOT NULL,result_json TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(device_id, op_id))",
  "CREATE TABLE IF NOT EXISTS change_log (seq INTEGER PRIMARY KEY,entity_type TEXT NOT NULL,entity_id TEXT NOT NULL,payload_json TEXT NOT NULL,created_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS writeback_jobs (job_id TEXT PRIMARY KEY,annotation_id TEXT NOT NULL,doc_id TEXT NOT NULL,target_rev INTEGER NOT NULL,op_type TEXT NOT NULL,op_version INTEGER NOT NULL DEFAULT 1,expected_content_hash TEXT,desired_line_text TEXT,desired_content_hash TEXT,status TEXT NOT NULL,writer_epoch INTEGER,lease_token TEXT,lease_expires_at INTEGER,lease_device_id TEXT,lease_path_version INTEGER,attempts INTEGER NOT NULL DEFAULT 0,next_retry_at INTEGER,blocked_reason TEXT,local_evidence_json TEXT,remote_evidence_json TEXT,conflict_local_line TEXT,conflict_byte_hash TEXT,conflict_version INTEGER NOT NULL DEFAULT 0,ack_hash TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(annotation_id,target_rev))",
  "CREATE UNIQUE INDEX IF NOT EXISTS active_file_lease ON writeback_jobs(doc_id) WHERE status='leased'",
  "CREATE INDEX IF NOT EXISTS writeback_ready ON writeback_jobs(status,next_retry_at,created_at)",
  "CREATE TABLE IF NOT EXISTS push_subscriptions (sub_id TEXT PRIMARY KEY,device_id TEXT NOT NULL UNIQUE,endpoint TEXT NOT NULL,p256dh TEXT NOT NULL,auth TEXT NOT NULL,gen INTEGER NOT NULL,status TEXT NOT NULL,last_ok_at INTEGER)",
  "CREATE TABLE IF NOT EXISTS push_slots (local_date TEXT NOT NULL,slot TEXT NOT NULL,state TEXT NOT NULL,digest_id TEXT,projection_epoch INTEGER NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(local_date,slot))",
  "CREATE TABLE IF NOT EXISTS push_digests (digest_id TEXT PRIMARY KEY,local_date TEXT NOT NULL,slot TEXT NOT NULL,projection_epoch INTEGER NOT NULL,lo_seq INTEGER NOT NULL,hi_seq INTEGER NOT NULL,items_json TEXT NOT NULL,created_at TEXT NOT NULL,expires_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS push_deliveries (delivery_id TEXT PRIMARY KEY,digest_id TEXT NOT NULL,channel TEXT NOT NULL,target_id TEXT NOT NULL,generation INTEGER NOT NULL,status TEXT NOT NULL,lease_expires_at INTEGER,deadline_at INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,next_retry_at INTEGER,provider_message_id TEXT,last_error_kind TEXT,shown_ack_at TEXT,opened_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(digest_id,channel,target_id,generation))",
  "CREATE INDEX IF NOT EXISTS push_due ON push_deliveries(status,next_retry_at)",
  "CREATE TABLE IF NOT EXISTS pending_publications (event_seq INTEGER PRIMARY KEY,payload_json TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS webhook_receipts (id TEXT PRIMARY KEY,created_at INTEGER NOT NULL)"
];
export interface RegistryRow extends Record<string, SqlStorageValue> {
  doc_id: string; repo_id: string; active_path: string; status: 'active' | 'deleted';
  last_blob_sha: string | null; last_content_rev: string | null; path_version: number; quarantined: number;
}
export class Store {
  readonly storage: DurableObjectStorage;
  constructor(storage: DurableObjectStorage) { this.storage = storage; }
  install() {
    for (const statement of [...ACCOUNT_SCHEMA, ...REVIEW_SCHEMA]) this.run(statement);
    for (const [key, value] of Object.entries({
      storage_epoch: '1', change_log_min_seq: '0', current_seq: '0', active_writer_epoch: '0',
      push_cursor_epoch: '1', push_cursor_seq: '0'
    })) this.run('INSERT OR IGNORE INTO account_meta VALUES (?,?)', key, value);
  }
  transaction<T>(action: () => T) { return this.storage.transactionSync(action); }
  run(query: string, ...args: SqlStorageValue[]) { return this.storage.sql.exec(query, ...args); }
  all<T extends Record<string, SqlStorageValue>>(query: string, ...args: SqlStorageValue[]) {
    return this.storage.sql.exec<T>(query, ...args).toArray();
  }
  one<T extends Record<string, SqlStorageValue>>(query: string, ...args: SqlStorageValue[]) {
    return this.all<T>(query, ...args)[0];
  }
  meta(key: string) { return this.one<{ value: string }>('SELECT value FROM account_meta WHERE key=?', key)?.value; }
  num(key: string) { return Number(this.meta(key) ?? 0); }
  set(key: string, value: string | number) {
    this.run('INSERT INTO account_meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, String(value));
  }
  change(entityType: SyncChangeItem['entityType'], id: string, payload: unknown, now: number) {
    const seq = this.num('current_seq') + 1;
    this.run('INSERT INTO change_log VALUES (?,?,?,?,?)', seq, entityType, id, JSON.stringify(payload), iso(now));
    this.set('current_seq', seq);
    return seq;
  }
  registry(docId: string) { return this.one<RegistryRow>('SELECT * FROM doc_registry WHERE doc_id=?', docId); }
}
