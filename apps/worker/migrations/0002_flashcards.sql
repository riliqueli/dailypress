CREATE TABLE IF NOT EXISTS flashcards (
 card_id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, deck TEXT NOT NULL,
 lang TEXT NOT NULL, front TEXT NOT NULL, back TEXT NOT NULL, extra TEXT,
 card_rev TEXT NOT NULL, sort_order INTEGER NOT NULL, extract_version TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_flashcards_doc ON flashcards(doc_id);
CREATE INDEX IF NOT EXISTS idx_flashcards_deck ON flashcards(deck,doc_id,sort_order);
CREATE TABLE IF NOT EXISTS flashcard_doc_state (
 doc_id TEXT PRIMARY KEY, projection_epoch INTEGER NOT NULL, source_rev TEXT NOT NULL,
 extract_version TEXT NOT NULL, card_count INTEGER NOT NULL, updated_at TEXT NOT NULL,
 diagnostics_json TEXT NOT NULL DEFAULT '{"count":0,"items":[]}'
);
