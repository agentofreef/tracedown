use std::sync::Mutex;

use rusqlite::Connection;

/// Tauri-managed state: a single SQLite connection behind a mutex.
pub struct AppState {
    pub db: Mutex<Connection>,
}

/// Create the schema if it does not exist yet.
pub fn init_schema(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        r#"
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;

        CREATE TABLE IF NOT EXISTS folders (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            name       TEXT NOT NULL,
            parent_id  INTEGER REFERENCES folders(id) ON DELETE CASCADE,
            organized  INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS documents (
            id               INTEGER PRIMARY KEY AUTOINCREMENT,
            title            TEXT NOT NULL,
            source_path      TEXT NOT NULL UNIQUE,
            folder_id        INTEGER REFERENCES folders(id) ON DELETE SET NULL,
            latest_hash      TEXT,
            size_bytes       INTEGER NOT NULL DEFAULT 0,
            tracking_enabled INTEGER NOT NULL DEFAULT 1,
            created_at       INTEGER NOT NULL,
            updated_at       INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS versions (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            document_id  INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
            content      TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            size_bytes   INTEGER NOT NULL,
            created_at   INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_versions_doc
            ON versions(document_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_documents_folder
            ON documents(folder_id);

        CREATE TABLE IF NOT EXISTS settings (
            key   TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS doc_tags (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
            tag         TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_doc_tags_doc ON doc_tags(document_id);
        CREATE INDEX IF NOT EXISTS idx_doc_tags_tag ON doc_tags(tag);

        CREATE VIRTUAL TABLE IF NOT EXISTS doc_fts USING fts5(
            title, summary, tags, body, doc_id UNINDEXED
        );

        -- embedding units: deduped keywords (tags) and per-document summaries
        CREATE TABLE IF NOT EXISTS terms (
            id       INTEGER PRIMARY KEY AUTOINCREMENT,
            text     TEXT NOT NULL UNIQUE,
            kind     TEXT NOT NULL,        -- 'tag' | 'summary'
            doc_id   INTEGER,              -- owning document for summaries
            embedded INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_terms_embedded ON terms(embedded);
        "#,
    )?;

    // Migrations for databases created before these columns existed.
    // ALTER fails with "duplicate column" once applied, which we ignore.
    let _ = conn.execute(
        "ALTER TABLE folders ADD COLUMN organized INTEGER NOT NULL DEFAULT 0",
        [],
    );
    let _ = conn.execute("ALTER TABLE documents ADD COLUMN summary TEXT", []);
    let _ = conn.execute("ALTER TABLE documents ADD COLUMN indexed_at INTEGER", []);
    let _ = conn.execute(
        "ALTER TABLE documents ADD COLUMN index_tokens INTEGER NOT NULL DEFAULT 0",
        [],
    );
    let _ = conn.execute("ALTER TABLE documents ADD COLUMN embedded_at INTEGER", []);

    Ok(())
}
