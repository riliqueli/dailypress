CREATE TABLE projection_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO projection_meta VALUES
 ('active_generation','1'), ('projection_epoch','1'), ('published_watermark_seq','0'),
 ('search_norm_version','norm_v1'), ('full_manifest_verified','0'), ('projection_revision','0');

CREATE TABLE documents (
 doc_id TEXT PRIMARY KEY, repo_path TEXT NOT NULL, column_key TEXT NOT NULL, source TEXT NOT NULL,
 doc_kind TEXT NOT NULL, issue_date TEXT, title TEXT NOT NULL, excerpt TEXT NOT NULL, banner_url TEXT,
 pair_of_doc_id TEXT, pair_status TEXT NOT NULL DEFAULT 'none', pair_candidates_json TEXT NOT NULL DEFAULT '[]',
 tags_json TEXT NOT NULL, aliases_json TEXT NOT NULL, has_math INTEGER NOT NULL, has_callout INTEGER NOT NULL,
 has_table INTEGER NOT NULL, git_blob_sha TEXT NOT NULL, content_rev TEXT NOT NULL,
 base_display_rev TEXT NOT NULL, display_rev TEXT NOT NULL, search_sig TEXT NOT NULL, body_md TEXT NOT NULL,
 canonical_text TEXT NOT NULL, raw_links_json TEXT NOT NULL DEFAULT '[]', frontmatter_links_json TEXT NOT NULL DEFAULT '[]',
 link_sig TEXT, first_seen_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT
);
CREATE UNIQUE INDEX idx_docs_active_path ON documents(repo_path) WHERE deleted_at IS NULL;
CREATE INDEX idx_docs_edition ON documents(issue_date DESC,column_key,source,doc_kind) WHERE deleted_at IS NULL;
CREATE INDEX idx_docs_pair ON documents(pair_of_doc_id) WHERE pair_of_doc_id IS NOT NULL AND deleted_at IS NULL;
CREATE TABLE doc_remote_evidence (
 doc_id TEXT PRIMARY KEY,commit_sha TEXT NOT NULL,git_blob_sha TEXT NOT NULL,block_status TEXT NOT NULL,
 block_eol TEXT,eof_flag INTEGER,lines_json TEXT NOT NULL DEFAULT '[]',previous_block_json TEXT,observed_at TEXT NOT NULL
);
CREATE TABLE doc_links (
 from_doc_id TEXT NOT NULL,occurrence_idx INTEGER NOT NULL,raw_target TEXT NOT NULL,heading TEXT,alias TEXT,
 status TEXT NOT NULL,target_doc_id TEXT,candidates_json TEXT,PRIMARY KEY(from_doc_id,occurrence_idx)
);
CREATE INDEX idx_links_target ON doc_links(target_doc_id) WHERE target_doc_id IS NOT NULL;
CREATE TABLE publish_events (
 event_seq INTEGER PRIMARY KEY AUTOINCREMENT,projection_epoch INTEGER NOT NULL,doc_id TEXT NOT NULL,
 column_key TEXT NOT NULL,source TEXT NOT NULL,doc_kind TEXT NOT NULL,issue_date TEXT NOT NULL,
 commit_sha TEXT NOT NULL,published_at TEXT NOT NULL,title TEXT NOT NULL DEFAULT '',excerpt TEXT NOT NULL DEFAULT '',
 UNIQUE(projection_epoch,doc_id)
);
CREATE INDEX idx_publish_cutoff ON publish_events(projection_epoch,event_seq,published_at);
CREATE TABLE staged_publish_events (doc_id TEXT PRIMARY KEY,commit_sha TEXT NOT NULL);
CREATE TABLE doc_fts_chunks (
 fts_rowid INTEGER PRIMARY KEY AUTOINCREMENT,doc_id TEXT NOT NULL,chunk_idx INTEGER NOT NULL,UNIQUE(doc_id,chunk_idx)
);
CREATE VIRTUAL TABLE documents_fts USING fts5(
 title_seg, body_seg, tokenize='unicode61 remove_diacritics 0',detail=full,content='',contentless_delete=1
);
