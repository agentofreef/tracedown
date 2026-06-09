use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::State;

use crate::db::AppState;
use crate::models::*;

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn hash_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// Columns selected for every Document read, including computed counts.
const DOC_COLS: &str = "id, title, source_path, folder_id, latest_hash, size_bytes, \
     tracking_enabled, created_at, updated_at, \
     (SELECT COUNT(*) FROM versions v WHERE v.document_id = documents.id), \
     summary, indexed_at, index_tokens, \
     (SELECT COUNT(*) FROM doc_tags t WHERE t.document_id = documents.id)";

fn map_doc(row: &rusqlite::Row) -> rusqlite::Result<Document> {
    let source_path: String = row.get(2)?;
    let missing = !Path::new(&source_path).exists();
    Ok(Document {
        id: row.get(0)?,
        title: row.get(1)?,
        source_path,
        folder_id: row.get(3)?,
        latest_hash: row.get(4)?,
        size_bytes: row.get(5)?,
        tracking_enabled: row.get::<_, i64>(6)? != 0,
        missing,
        version_count: row.get(9)?,
        summary: row.get(10)?,
        indexed_at: row.get(11)?,
        index_tokens: row.get(12)?,
        tag_count: row.get(13)?,
        created_at: row.get(7)?,
        updated_at: row.get(8)?,
    })
}

fn load_document(conn: &Connection, id: i64) -> Result<Document, String> {
    conn.query_row(
        &format!("SELECT {DOC_COLS} FROM documents WHERE id = ?1"),
        params![id],
        map_doc,
    )
    .map_err(|e| e.to_string())
}

fn load_versions(conn: &Connection, doc_id: i64) -> Result<Vec<VersionMeta>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, document_id, content_hash, size_bytes, created_at \
             FROM versions WHERE document_id = ?1 ORDER BY created_at DESC, id DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![doc_id], |row| {
            Ok(VersionMeta {
                id: row.get(0)?,
                document_id: row.get(1)?,
                content_hash: row.get(2)?,
                size_bytes: row.get(3)?,
                created_at: row.get(4)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())
}

/// Core "git-like" step: compare the on-disk file to the latest snapshot and
/// save a new version when it differs. Shared by open/refresh.
fn do_refresh(conn: &Connection, doc_id: i64) -> Result<RefreshStatus, String> {
    let doc = load_document(conn, doc_id)?;
    let path = Path::new(&doc.source_path);

    let meta = match std::fs::metadata(path) {
        Ok(m) => m,
        Err(_) => return Ok(RefreshStatus::Missing),
    };
    let size = meta.len();
    let now = now_millis();

    // Guard: files over the cap are browsable but not tracked.
    if size > MAX_TRACK_BYTES {
        conn.execute(
            "UPDATE documents SET tracking_enabled = 0, size_bytes = ?1, updated_at = ?2 WHERE id = ?3",
            params![size as i64, now, doc_id],
        )
        .map_err(|e| e.to_string())?;
        return Ok(RefreshStatus::TooLarge {
            size_bytes: size as i64,
        });
    }

    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    let hash = hash_bytes(&bytes);

    // Unchanged: hash matches the latest snapshot.
    if doc.latest_hash.as_deref() == Some(hash.as_str()) {
        conn.execute(
            "UPDATE documents SET tracking_enabled = 1, size_bytes = ?1 WHERE id = ?2",
            params![size as i64, doc_id],
        )
        .map_err(|e| e.to_string())?;
        return Ok(RefreshStatus::Unchanged);
    }

    // Changed (or first snapshot): store a new version.
    let content = String::from_utf8_lossy(&bytes).into_owned();
    conn.execute(
        "INSERT INTO versions (document_id, content, content_hash, size_bytes, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![doc_id, content, hash, size as i64, now],
    )
    .map_err(|e| e.to_string())?;
    let version_id = conn.last_insert_rowid();
    conn.execute(
        "UPDATE documents SET latest_hash = ?1, size_bytes = ?2, tracking_enabled = 1, updated_at = ?3 WHERE id = ?4",
        params![hash, size as i64, now, doc_id],
    )
    .map_err(|e| e.to_string())?;

    Ok(RefreshStatus::Changed {
        version_id,
        created_at: now,
    })
}

fn is_markdown_name(name: &str) -> bool {
    let l = name.to_lowercase();
    l.ends_with(".md") || l.ends_with(".markdown") || l.ends_with(".mdown") || l.ends_with(".mkd")
}

/// Find a folder by (name, parent) or create it with the given organized flag.
/// Returns (id, created?).
fn get_or_create_folder(
    conn: &Connection,
    name: &str,
    parent_id: Option<i64>,
    organized: bool,
) -> Result<(i64, bool), String> {
    let existing: Option<i64> = match parent_id {
        Some(p) => conn
            .query_row(
                "SELECT id FROM folders WHERE name = ?1 AND parent_id = ?2",
                params![name, p],
                |r| r.get(0),
            )
            .optional(),
        None => conn
            .query_row(
                "SELECT id FROM folders WHERE name = ?1 AND parent_id IS NULL AND organized = ?2",
                params![name, organized as i64],
                |r| r.get(0),
            )
            .optional(),
    }
    .map_err(|e| e.to_string())?;

    if let Some(id) = existing {
        return Ok((id, false));
    }
    let now = now_millis();
    conn.execute(
        "INSERT INTO folders (name, parent_id, organized, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![name, parent_id, organized as i64, now],
    )
    .map_err(|e| e.to_string())?;
    Ok((conn.last_insert_rowid(), true))
}

/// Recursively collect markdown files, skipping dotfiles/dirs and symlinks
/// (so .git and friends are ignored and link loops are avoided).
fn collect_md(dir: &Path, out: &mut Vec<PathBuf>) {
    let rd = match std::fs::read_dir(dir) {
        Ok(r) => r,
        Err(_) => return,
    };
    for entry in rd.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with('.') {
            continue;
        }
        let ft = match entry.file_type() {
            Ok(f) => f,
            Err(_) => continue,
        };
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            collect_md(&entry.path(), out);
        } else if ft.is_file() && is_markdown_name(&name) {
            out.push(entry.path());
        }
    }
}

/// Import a single file path as a referenced document (idempotent on path).
fn import_one(
    conn: &Connection,
    raw_path: &str,
    folder_id: Option<i64>,
) -> Result<Document, String> {
    let canonical = std::fs::canonicalize(raw_path)
        .map_err(|e| format!("{raw_path}: {e}"))?
        .to_string_lossy()
        .into_owned();

    // Only accept markdown-ish files.
    let lower = canonical.to_lowercase();
    if !(lower.ends_with(".md")
        || lower.ends_with(".markdown")
        || lower.ends_with(".mdown")
        || lower.ends_with(".mkd")
        || lower.ends_with(".txt"))
    {
        return Err(format!("不是 markdown 文件: {canonical}"));
    }

    // Dedup on path: return the existing row if already imported.
    if let Ok(existing_id) = conn.query_row(
        "SELECT id FROM documents WHERE source_path = ?1",
        params![canonical],
        |r| r.get::<_, i64>(0),
    ) {
        return load_document(conn, existing_id);
    }

    let title = Path::new(&canonical)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "untitled".into());
    let size = std::fs::metadata(&canonical).map_err(|e| e.to_string())?.len();
    let tracking = size <= MAX_TRACK_BYTES;
    let now = now_millis();

    conn.execute(
        "INSERT INTO documents (title, source_path, folder_id, latest_hash, size_bytes, tracking_enabled, created_at, updated_at) \
         VALUES (?1, ?2, ?3, NULL, ?4, ?5, ?6, ?6)",
        params![title, canonical, folder_id, size as i64, tracking as i64, now],
    )
    .map_err(|e| e.to_string())?;
    let doc_id = conn.last_insert_rowid();

    // Seed the first version when within the tracking budget.
    if tracking {
        let _ = do_refresh(conn, doc_id)?;
    }

    load_document(conn, doc_id)
}

/// Public so the macOS "open file" event handler can import without State.
pub fn import_paths_inner(
    conn: &Connection,
    paths: &[String],
    folder_id: Option<i64>,
) -> Vec<Document> {
    let mut out = Vec::new();
    for p in paths {
        if let Ok(doc) = import_one(conn, p, folder_id) {
            out.push(doc);
        }
    }
    out
}

// ---------------------------------------------------------------------------
// commands — documents
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn import_paths(
    state: State<AppState>,
    paths: Vec<String>,
    folder_id: Option<i64>,
) -> Result<Vec<Document>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    Ok(import_paths_inner(&conn, &paths, folder_id))
}

/// Import a directory tree: recursively scan for markdown, mirror the on-disk
/// folder structure as virtual folders, but only create folders that actually
/// (transitively) contain markdown — empty branches are pruned automatically
/// because folders are created lazily on the path to each markdown file.
#[tauri::command]
pub fn import_directory(
    state: State<AppState>,
    path: String,
    parent_id: Option<i64>,
) -> Result<ImportSummary, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    import_directory_inner(&conn, &path, parent_id)
}

/// Unified import: each path may be a file or a directory. Files are imported
/// directly; directories are scanned (with empty-folder pruning). Used by both
/// drag-and-drop and the import buttons.
#[tauri::command]
pub fn import_mixed(
    state: State<AppState>,
    paths: Vec<String>,
    parent_id: Option<i64>,
) -> Result<ImportSummary, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let mut folders_created = 0i64;
    let mut documents_imported = 0i64;
    let mut skipped = 0i64;
    for p in &paths {
        if Path::new(p).is_dir() {
            match import_directory_inner(&conn, p, parent_id) {
                Ok(s) => {
                    folders_created += s.folders_created;
                    documents_imported += s.documents_imported;
                    skipped += s.skipped;
                }
                Err(_) => skipped += 1,
            }
        } else {
            match import_one(&conn, p, parent_id) {
                Ok(_) => documents_imported += 1,
                Err(_) => skipped += 1,
            }
        }
    }
    Ok(ImportSummary {
        folders_created,
        documents_imported,
        skipped,
    })
}

fn import_directory_inner(
    conn: &Connection,
    path: &str,
    parent_id: Option<i64>,
) -> Result<ImportSummary, String> {
    let root = std::fs::canonicalize(path).map_err(|e| e.to_string())?;
    if !root.is_dir() {
        return Err(format!("不是目录: {}", root.to_string_lossy()));
    }

    let mut files: Vec<PathBuf> = Vec::new();
    collect_md(&root, &mut files);

    let root_name = root
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "导入".into());

    let mut folders_created = 0i64;
    let mut documents_imported = 0i64;
    let mut skipped = 0i64;

    // Top-level folder named after the imported directory.
    // Imported folders land in the "未整理" inbox (organized = false).
    let (root_id, created) = get_or_create_folder(conn, &root_name, parent_id, false)?;
    if created {
        folders_created += 1;
    }

    for file in files {
        let rel = file.strip_prefix(&root).unwrap_or(&file);
        let mut cur_parent = root_id;
        if let Some(rel_parent) = rel.parent() {
            for comp in rel_parent.components() {
                if let std::path::Component::Normal(os) = comp {
                    let name = os.to_string_lossy().into_owned();
                    let (id, created) = get_or_create_folder(conn, &name, Some(cur_parent), false)?;
                    if created {
                        folders_created += 1;
                    }
                    cur_parent = id;
                }
            }
        }
        match import_one(conn, &file.to_string_lossy(), Some(cur_parent)) {
            Ok(_) => documents_imported += 1,
            Err(_) => skipped += 1,
        }
    }

    Ok(ImportSummary {
        folders_created,
        documents_imported,
        skipped,
    })
}

#[tauri::command]
pub fn list_all_documents(state: State<AppState>) -> Result<Vec<Document>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {DOC_COLS} FROM documents ORDER BY updated_at DESC"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], map_doc).map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())
}

/// `folder_id = None` lists *uncategorized* documents (folder_id IS NULL).
#[tauri::command]
pub fn list_documents(
    state: State<AppState>,
    folder_id: Option<i64>,
) -> Result<Vec<Document>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let sql = match folder_id {
        Some(_) => format!("SELECT {DOC_COLS} FROM documents WHERE folder_id = ?1 ORDER BY updated_at DESC"),
        None => format!("SELECT {DOC_COLS} FROM documents WHERE folder_id IS NULL ORDER BY updated_at DESC"),
    };
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = match folder_id {
        Some(id) => stmt.query_map(params![id], map_doc),
        None => stmt.query_map([], map_doc),
    }
    .map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_document(state: State<AppState>, doc_id: i64) -> Result<Document, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    load_document(&conn, doc_id)
}

/// All documents in a folder *and every descendant subfolder* (for recursive
/// folder indexing).
#[tauri::command]
pub fn list_documents_recursive(
    state: State<AppState>,
    folder_id: i64,
) -> Result<Vec<Document>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let sql = format!(
        "WITH RECURSIVE sub(id) AS (
            SELECT ?1
            UNION ALL
            SELECT f.id FROM folders f JOIN sub ON f.parent_id = sub.id
         )
         SELECT {DOC_COLS} FROM documents
         WHERE folder_id IN (SELECT id FROM sub)
         ORDER BY updated_at DESC"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![folder_id], map_doc)
        .map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn move_document(
    state: State<AppState>,
    doc_id: i64,
    folder_id: Option<i64>,
) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "UPDATE documents SET folder_id = ?1 WHERE id = ?2",
        params![folder_id, doc_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn rename_document(state: State<AppState>, doc_id: i64, title: String) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "UPDATE documents SET title = ?1 WHERE id = ?2",
        params![title, doc_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Removes the document (and its versions) from the library. The file on disk
/// is left untouched — Tracedown only holds a reference.
#[tauri::command]
pub fn delete_document(state: State<AppState>, doc_id: i64) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM documents WHERE id = ?1", params![doc_id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Open for viewing: refresh (auto-saving a version if changed) then return the
/// current content + version timeline.
#[tauri::command]
pub fn open_document(state: State<AppState>, doc_id: i64) -> Result<OpenResult, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let refresh = do_refresh(&conn, doc_id)?;
    let document = load_document(&conn, doc_id)?;
    let versions = load_versions(&conn, doc_id)?;

    let content = match &refresh {
        RefreshStatus::TooLarge { .. } | RefreshStatus::Missing => None,
        _ => std::fs::read(&document.source_path)
            .ok()
            .map(|b| String::from_utf8_lossy(&b).into_owned()),
    };

    Ok(OpenResult {
        document,
        refresh,
        content,
        versions,
    })
}

/// Manual refresh button: same logic without re-reading content for the viewer.
#[tauri::command]
pub fn refresh_document(state: State<AppState>, doc_id: i64) -> Result<RefreshStatus, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    do_refresh(&conn, doc_id)
}

/// Capped raw read, used by the UI to preview too-large / untracked files.
#[tauri::command]
pub fn read_raw(
    state: State<AppState>,
    doc_id: i64,
    max_bytes: Option<u64>,
) -> Result<String, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let doc = load_document(&conn, doc_id)?;
    let bytes = std::fs::read(&doc.source_path).map_err(|e| e.to_string())?;
    let slice = match max_bytes {
        Some(cap) if (bytes.len() as u64) > cap => &bytes[..cap as usize],
        _ => &bytes[..],
    };
    Ok(String::from_utf8_lossy(slice).into_owned())
}

// ---------------------------------------------------------------------------
// commands — versions
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn list_versions(state: State<AppState>, doc_id: i64) -> Result<Vec<VersionMeta>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    load_versions(&conn, doc_id)
}

#[tauri::command]
pub fn get_version_content(state: State<AppState>, version_id: i64) -> Result<String, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    conn.query_row(
        "SELECT content FROM versions WHERE id = ?1",
        params![version_id],
        |r| r.get::<_, String>(0),
    )
    .map_err(|e| e.to_string())
}

/// Export a stored snapshot's content to a chosen path ("拖出"/导出).
#[tauri::command]
pub fn export_version(
    state: State<AppState>,
    version_id: i64,
    dest_path: String,
) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let content: String = conn
        .query_row(
            "SELECT content FROM versions WHERE id = ?1",
            params![version_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    std::fs::write(&dest_path, content).map_err(|e| e.to_string())?;
    Ok(())
}

// ---------------------------------------------------------------------------
// commands — folders
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn list_folders(state: State<AppState>) -> Result<Vec<Folder>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare(
            "SELECT id, name, parent_id, organized, created_at \
             FROM folders ORDER BY name COLLATE NOCASE",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(Folder {
                id: row.get(0)?,
                name: row.get(1)?,
                parent_id: row.get(2)?,
                organized: row.get::<_, i64>(3)? != 0,
                created_at: row.get(4)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn create_folder(
    state: State<AppState>,
    name: String,
    parent_id: Option<i64>,
    organized: bool,
) -> Result<Folder, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let now = now_millis();
    conn.execute(
        "INSERT INTO folders (name, parent_id, organized, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![name, parent_id, organized as i64, now],
    )
    .map_err(|e| e.to_string())?;
    let id = conn.last_insert_rowid();
    Ok(Folder {
        id,
        name,
        parent_id,
        organized,
        created_at: now,
    })
}

/// Move a folder (and its whole subtree) between the inbox and the organized
/// area. The folder is detached to become a root of its destination zone.
#[tauri::command]
pub fn set_folder_organized(
    state: State<AppState>,
    id: i64,
    organized: bool,
) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    // flip organized for the whole subtree
    conn.execute(
        "WITH RECURSIVE sub(id) AS (
            SELECT ?1
            UNION ALL
            SELECT f.id FROM folders f JOIN sub ON f.parent_id = sub.id
         )
         UPDATE folders SET organized = ?2 WHERE id IN (SELECT id FROM sub)",
        params![id, organized as i64],
    )
    .map_err(|e| e.to_string())?;
    // detach the promoted/demoted folder to a zone root
    conn.execute(
        "UPDATE folders SET parent_id = NULL WHERE id = ?1",
        params![id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn rename_folder(state: State<AppState>, id: i64, name: String) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "UPDATE folders SET name = ?1 WHERE id = ?2",
        params![name, id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Deletes a folder (and nested folders via cascade). Documents inside are kept
/// and become uncategorized (folder_id -> NULL).
#[tauri::command]
pub fn delete_folder(state: State<AppState>, id: i64) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM folders WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

// ---------------------------------------------------------------------------
// AI indexing (tags + short summary), groundwork for a future graph
// ---------------------------------------------------------------------------

const INDEX_SYSTEM_PROMPT: &str = "You are a document indexer. The user message starts with the document's folder location and the names of neighboring files (same folder and subfolders); use that structural context to inform your tags. Then read the markdown body and respond with ONLY a compact JSON object: {\"summary\": a single short sentence (<=30 words) in the same language as the document, \"tags\": an array of 10 to 20 concise topical tags (no duplicates)}. Output JSON only — no markdown, no code fences, no commentary.";

fn read_setting(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row("SELECT value FROM settings WHERE key = ?1", params![key], |r| {
        r.get::<_, String>(0)
    })
    .optional()
    .ok()
    .flatten()
}

fn load_ai_settings(conn: &Connection) -> AiSettings {
    read_setting(conn, "ai_settings")
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn active_profile(settings: &AiSettings) -> Option<AiProfile> {
    settings
        .profiles
        .iter()
        .find(|p| Some(&p.id) == settings.active_id.as_ref())
        .cloned()
        .or_else(|| settings.profiles.first().cloned())
}

fn load_doc_index(conn: &Connection, doc_id: i64) -> Result<DocIndex, String> {
    let doc = load_document(conn, doc_id)?;
    let mut stmt = conn
        .prepare("SELECT tag FROM doc_tags WHERE document_id = ?1 ORDER BY id")
        .map_err(|e| e.to_string())?;
    let tags = stmt
        .query_map(params![doc_id], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())?;
    Ok(DocIndex {
        summary: doc.summary,
        tags,
        indexed_at: doc.indexed_at,
        index_tokens: doc.index_tokens,
    })
}

/// Read a response as text, then parse JSON — surfacing the raw body on any
/// HTTP error or non-JSON payload so failures are diagnosable.
async fn resp_to_json(resp: reqwest::Response) -> Result<Value, String> {
    let url = resp.url().clone();
    let status = resp.status();
    let text = resp.text().await.map_err(|e| format!("读取响应失败: {e}"))?;
    let snippet: String = text.chars().take(400).collect();
    if !status.is_success() {
        return Err(format!("接口返回 {status}\n请求 URL: {url}\n响应: {snippet}"));
    }
    serde_json::from_str(&text)
        .map_err(|e| format!("返回不是 JSON ({e})\n请求 URL: {url}\n响应: {snippet}"))
}

async fn fetch_models(format: &str, base_url: &str, api_key: &str) -> Result<Vec<String>, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .connect_timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| e.to_string())?;
    let base = base_url.trim_end_matches('/');
    let resp = if format == "anthropic" {
        client
            .get(format!("{base}/v1/models"))
            .header("x-api-key", api_key)
            .header("anthropic-version", "2023-06-01")
            .send()
            .await
    } else {
        client
            .get(format!("{base}/models"))
            .bearer_auth(api_key)
            .send()
            .await
    }
    .map_err(|e| e.to_string())?;

    let v = resp_to_json(resp).await?;
    let mut models: Vec<String> = v["data"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|m| m["id"].as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    models.sort();
    Ok(models)
}

async fn call_llm(profile: &AiProfile, content: &str) -> Result<(String, i64), String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(120))
        .connect_timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| e.to_string())?;
    let base = profile.base_url.trim_end_matches('/');
    if profile.format == "anthropic" {
        let body = json!({
            "model": profile.model,
            "max_tokens": 1024,
            "system": INDEX_SYSTEM_PROMPT,
            "messages": [{ "role": "user", "content": content }],
        });
        let resp = client
            .post(format!("{base}/v1/messages"))
            .header("x-api-key", &profile.api_key)
            .header("anthropic-version", "2023-06-01")
            .json(&body)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let v = resp_to_json(resp).await?;
        let text = v["content"][0]["text"].as_str().unwrap_or("").to_string();
        let tokens = v["usage"]["input_tokens"].as_i64().unwrap_or(0)
            + v["usage"]["output_tokens"].as_i64().unwrap_or(0);
        Ok((text, tokens))
    } else {
        let body = json!({
            "model": profile.model,
            "temperature": 0.2,
            "messages": [
                { "role": "system", "content": INDEX_SYSTEM_PROMPT },
                { "role": "user", "content": content },
            ],
        });
        let resp = client
            .post(format!("{base}/chat/completions"))
            .bearer_auth(&profile.api_key)
            .json(&body)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let v = resp_to_json(resp).await?;
        let text = v["choices"][0]["message"]["content"]
            .as_str()
            .unwrap_or("")
            .to_string();
        let tokens = v["usage"]["total_tokens"].as_i64().unwrap_or(0);
        Ok((text, tokens))
    }
}

fn parse_analysis(raw: &str) -> Result<(String, Vec<String>), String> {
    let mut cleaned = raw.trim();
    if let Some(rest) = cleaned.strip_prefix("```json") {
        cleaned = rest;
    } else if let Some(rest) = cleaned.strip_prefix("```") {
        cleaned = rest;
    }
    cleaned = cleaned.trim_end_matches("```").trim();
    let json_slice = match (cleaned.find('{'), cleaned.rfind('}')) {
        (Some(s), Some(e)) if e > s => &cleaned[s..=e],
        _ => cleaned,
    };
    #[derive(serde::Deserialize)]
    struct Parsed {
        #[serde(default)]
        summary: String,
        #[serde(default)]
        tags: Vec<String>,
    }
    let p: Parsed =
        serde_json::from_str(json_slice).map_err(|e| format!("AI 返回解析失败: {e}"))?;
    // dedupe, trim, drop empties, clamp to 20
    let mut seen = std::collections::HashSet::new();
    let tags: Vec<String> = p
        .tags
        .into_iter()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty() && seen.insert(t.to_lowercase()))
        .take(20)
        .collect();
    Ok((p.summary.trim().to_string(), tags))
}

#[tauri::command]
pub fn get_ai_settings(state: State<AppState>) -> Result<AiSettings, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    Ok(load_ai_settings(&conn))
}

#[tauri::command]
pub fn save_ai_settings(state: State<AppState>, settings: AiSettings) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let json = serde_json::to_string(&settings).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO settings (key, value) VALUES ('ai_settings', ?1)
         ON CONFLICT(key) DO UPDATE SET value = ?1",
        params![json],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn ai_list_models(
    format: String,
    base_url: String,
    api_key: String,
) -> Result<Vec<String>, String> {
    fetch_models(&format, &base_url, &api_key).await
}

/// Test an AI profile with a minimal live call; returns a short success string
/// or the underlying error (so the settings page can show exactly what failed).
#[tauri::command]
pub async fn ai_test(
    format: String,
    base_url: String,
    api_key: String,
    model: String,
) -> Result<String, String> {
    if model.trim().is_empty() {
        return Err("请先填写 Model".to_string());
    }
    let profile = AiProfile {
        id: String::new(),
        name: String::new(),
        format,
        base_url,
        model,
        api_key,
        embed_model: String::new(),
        embed_base_url: String::new(),
        embed_api_key: String::new(),
    };
    let (raw, tokens) = call_llm(
        &profile,
        "ping. Reply with a tiny JSON like {\"summary\":\"ok\",\"tags\":[\"test\"]}.",
    )
    .await?;
    let snippet: String = raw.trim().chars().take(120).collect();
    Ok(format!("连接成功 · 用了 {tokens} tokens · 返回片段: {snippet}"))
}

#[tauri::command]
pub fn get_doc_tags(state: State<AppState>, doc_id: i64) -> Result<DocIndex, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    load_doc_index(&conn, doc_id)
}

/// Build a "a/b/c" path for a folder by walking up its parents.
fn folder_path(conn: &Connection, folder_id: i64) -> String {
    let mut parts = Vec::new();
    let mut cur = Some(folder_id);
    let mut guard = 0;
    while let Some(fid) = cur {
        guard += 1;
        if guard > 64 {
            break;
        }
        match conn
            .query_row(
                "SELECT name, parent_id FROM folders WHERE id = ?1",
                params![fid],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<i64>>(1)?)),
            )
            .optional()
        {
            Ok(Some((name, parent))) => {
                parts.push(name);
                cur = parent;
            }
            _ => break,
        }
    }
    parts.reverse();
    parts.join("/")
}

fn titles_for(conn: &Connection, sql: &str, p: &[&dyn rusqlite::ToSql]) -> Vec<String> {
    let mut stmt = match conn.prepare(sql) {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    let result = match stmt.query_map(p, |r| r.get::<_, String>(0)) {
        Ok(rows) => rows.filter_map(|r| r.ok()).collect(),
        Err(_) => Vec::new(),
    };
    result
}

/// Structural context for a document: its folder path, sibling file names, and
/// names of files in subfolders. Fed to the LLM for location-aware tagging.
fn build_context(conn: &Connection, doc: &Document) -> String {
    let mut out = String::new();
    match doc.folder_id {
        Some(fid) => {
            out.push_str(&format!("目录: {}\n", folder_path(conn, fid)));
            let siblings = titles_for(
                conn,
                "SELECT title FROM documents WHERE folder_id = ?1 AND id <> ?2 ORDER BY title LIMIT 40",
                &[&fid, &doc.id],
            );
            if !siblings.is_empty() {
                out.push_str(&format!("同目录其他文件: {}\n", siblings.join(", ")));
            }
            let descendants = titles_for(
                conn,
                "WITH RECURSIVE sub(id) AS (
                    SELECT id FROM folders WHERE parent_id = ?1
                    UNION ALL
                    SELECT f.id FROM folders f JOIN sub ON f.parent_id = sub.id
                 )
                 SELECT title FROM documents WHERE folder_id IN (SELECT id FROM sub) ORDER BY title LIMIT 40",
                &[&fid],
            );
            if !descendants.is_empty() {
                out.push_str(&format!("子目录文件: {}\n", descendants.join(", ")));
            }
        }
        None => out.push_str("目录: 未整理(根)\n"),
    }
    out
}

/// Index one document: produce a short summary + tags via the active AI profile
/// and persist them. Network happens outside the DB lock.
#[tauri::command]
pub async fn analyze_document(
    state: State<'_, AppState>,
    doc_id: i64,
) -> Result<AnalyzeResult, String> {
    // read profile + path under a short-lived lock (guard must not cross await)
    let (profile, source_path, title, context) = {
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        let settings = load_ai_settings(&conn);
        let profile = active_profile(&settings)
            .ok_or_else(|| "未配置 AI:请到设置添加并激活一套配置".to_string())?;
        let doc = load_document(&conn, doc_id)?;
        let context = build_context(&conn, &doc);
        (profile, doc.source_path, doc.title, context)
    };

    let bytes = std::fs::read(&source_path).map_err(|e| e.to_string())?;
    // cap the body to ~8000 chars to bound token usage (char-safe truncation)
    let body: String = String::from_utf8_lossy(&bytes).chars().take(8000).collect();
    let content = format!("文件名: {title}\n{context}---\n正文:\n{body}");

    let (raw, tokens) = call_llm(&profile, &content).await?;
    let (summary, tags) = parse_analysis(&raw)?;
    let now = now_millis();

    {
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE documents SET summary = ?1, indexed_at = ?2, index_tokens = ?3 WHERE id = ?4",
            params![summary, now, tokens, doc_id],
        )
        .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM doc_tags WHERE document_id = ?1", params![doc_id])
            .map_err(|e| e.to_string())?;
        for t in &tags {
            conn.execute(
                "INSERT INTO doc_tags (document_id, tag) VALUES (?1, ?2)",
                params![doc_id, t],
            )
            .map_err(|e| e.to_string())?;
        }
    }

    Ok(AnalyzeResult {
        summary,
        tags,
        tokens,
    })
}

// ---------------------------------------------------------------------------
// knowledge graph (Layer 0: tag co-occurrence + markdown links)
// ---------------------------------------------------------------------------

/// Extract link targets from markdown: `[[wikilinks]]` (by name) and
/// `](path.md)` links (by filename stem). Returns raw names to resolve.
fn extract_link_targets(content: &str) -> Vec<String> {
    let mut out = Vec::new();
    for part in content.split("[[").skip(1) {
        if let Some(end) = part.find("]]") {
            let inner = &part[..end];
            let name = inner.split(['|', '#']).next().unwrap_or(inner).trim();
            if !name.is_empty() {
                out.push(name.to_string());
            }
        }
    }
    for part in content.split("](").skip(1) {
        if let Some(end) = part.find(')') {
            let target = &part[..end];
            let path = target.split_whitespace().next().unwrap_or(target);
            let lower = path.to_lowercase();
            if lower.ends_with(".md")
                || lower.ends_with(".markdown")
                || lower.ends_with(".mdown")
                || lower.ends_with(".mkd")
            {
                let clean = path.split(['#', '?']).next().unwrap_or(path);
                if let Some(stem) = Path::new(clean).file_stem() {
                    let stem = stem.to_string_lossy().into_owned();
                    if !stem.is_empty() {
                        out.push(stem);
                    }
                }
            }
        }
    }
    out
}

#[tauri::command]
pub fn get_graph(state: State<AppState>) -> Result<Graph, String> {
    use std::collections::{HashMap, HashSet};
    let conn = state.db.lock().map_err(|e| e.to_string())?;

    let docs: Vec<(i64, String, Option<String>, String)> = {
        let mut stmt = conn
            .prepare("SELECT id, title, summary, source_path FROM documents")
            .map_err(|e| e.to_string())?;
        let v: Vec<_> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        v
    };

    // resolution: lowercase title and filename stem -> doc id
    let mut by_name: HashMap<String, i64> = HashMap::new();
    for (id, title, _s, path) in &docs {
        by_name.entry(title.to_lowercase()).or_insert(*id);
        if let Some(stem) = Path::new(path).file_stem() {
            by_name
                .entry(stem.to_string_lossy().to_lowercase())
                .or_insert(*id);
        }
    }

    let mut nodes: Vec<GraphNode> = Vec::new();
    for (id, title, summary, _p) in &docs {
        nodes.push(GraphNode {
            id: format!("d:{id}"),
            kind: "doc".into(),
            label: title.clone(),
            summary: summary.clone(),
            doc_id: Some(*id),
        });
    }

    let mut edges: Vec<GraphEdge> = Vec::new();
    let mut edge_seen: HashSet<(String, String)> = HashSet::new();
    let mut tag_seen: HashSet<String> = HashSet::new();

    let tagrows: Vec<(i64, String)> = {
        let mut stmt = conn
            .prepare("SELECT document_id, tag FROM doc_tags")
            .map_err(|e| e.to_string())?;
        let v: Vec<_> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        v
    };
    for (doc_id, tag) in &tagrows {
        let tid = format!("t:{tag}");
        if tag_seen.insert(tag.clone()) {
            nodes.push(GraphNode {
                id: tid.clone(),
                kind: "tag".into(),
                label: tag.clone(),
                summary: None,
                doc_id: None,
            });
        }
        let s = format!("d:{doc_id}");
        if edge_seen.insert((s.clone(), tid.clone())) {
            edges.push(GraphEdge {
                source: s,
                target: tid,
                kind: "tag".into(),
            });
        }
    }

    // doc -> doc links from the latest stored version content
    for (id, _title, _summary, _path) in &docs {
        let content: Option<String> = conn
            .query_row(
                "SELECT content FROM versions WHERE document_id = ?1 ORDER BY created_at DESC, id DESC LIMIT 1",
                params![id],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten();
        let content = match content {
            Some(c) => c,
            None => continue,
        };
        for name in extract_link_targets(&content) {
            if let Some(&target) = by_name.get(&name.to_lowercase()) {
                if target == *id {
                    continue;
                }
                let s = format!("d:{id}");
                let t = format!("d:{target}");
                if edge_seen.insert((s.clone(), t.clone())) {
                    edges.push(GraphEdge {
                        source: s,
                        target: t,
                        kind: "link".into(),
                    });
                }
            }
        }
    }

    Ok(Graph { nodes, edges })
}

// ---------------------------------------------------------------------------
// embeddings (term-based: deduped keywords + summaries) + hybrid search
// ---------------------------------------------------------------------------

fn write_setting(conn: &Connection, key: &str, value: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = ?2",
        params![key, value],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn table_exists(conn: &Connection, name: &str) -> bool {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE name = ?1",
        params![name],
        |_| Ok(()),
    )
    .optional()
    .ok()
    .flatten()
    .is_some()
}

/// Create the vec0 table at `dim`; if the stored dim changed, wipe + re-embed.
fn ensure_vec_table(conn: &Connection, dim: i64) -> Result<(), String> {
    let stored: Option<i64> = read_setting(conn, "embed_dim_actual").and_then(|s| s.parse().ok());
    if stored.map(|d| d != dim).unwrap_or(false) {
        conn.execute("DROP TABLE IF EXISTS vec_terms", [])
            .map_err(|e| e.to_string())?;
        conn.execute("UPDATE terms SET embedded = 0", [])
            .map_err(|e| e.to_string())?;
    }
    conn.execute(
        &format!(
            "CREATE VIRTUAL TABLE IF NOT EXISTS vec_terms USING vec0(term_id INTEGER PRIMARY KEY, embedding float[{dim}])"
        ),
        [],
    )
    .map_err(|e| e.to_string())?;
    write_setting(conn, "embed_dim_actual", &dim.to_string())?;
    Ok(())
}

/// Resolve the embeddings endpoint base/key (with optional per-profile override).
fn embed_endpoint(profile: &AiProfile) -> (String, String) {
    let base = if profile.embed_base_url.trim().is_empty() {
        profile.base_url.clone()
    } else {
        profile.embed_base_url.clone()
    };
    let key = if profile.embed_api_key.trim().is_empty() {
        profile.api_key.clone()
    } else {
        profile.embed_api_key.clone()
    };
    (base, key)
}

/// Batch embeddings call (OpenAI-style /embeddings, list input). Returns the
/// vectors in input order + token usage.
async fn fetch_embeddings(
    profile: &AiProfile,
    texts: &[String],
    dim: i64,
) -> Result<(Vec<Vec<f32>>, i64), String> {
    let (base, key) = embed_endpoint(profile);
    let base = base.trim_end_matches('/');
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(120))
        .connect_timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| e.to_string())?;
    let body = json!({ "model": profile.embed_model, "input": texts, "dimensions": dim });
    let resp = client
        .post(format!("{base}/embeddings"))
        .bearer_auth(&key)
        .json(&body)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let v = resp_to_json(resp).await?;
    let arr = v["data"]
        .as_array()
        .ok_or_else(|| format!("embeddings 返回缺少 data: {v}"))?;
    let mut items: Vec<(i64, Vec<f32>)> = arr
        .iter()
        .map(|e| {
            let idx = e["index"].as_i64().unwrap_or(0);
            let emb = e["embedding"]
                .as_array()
                .map(|a| a.iter().filter_map(|x| x.as_f64().map(|f| f as f32)).collect())
                .unwrap_or_default();
            (idx, emb)
        })
        .collect();
    items.sort_by_key(|(i, _)| *i);
    let embs: Vec<Vec<f32>> = items.into_iter().map(|(_, e)| e).collect();
    let tokens = v["usage"]["total_tokens"].as_i64().unwrap_or(0);
    Ok((embs, tokens))
}

/// Register deduped tags + summaries into `terms`; returns pending (un-embedded) count.
#[tauri::command]
pub fn sync_terms(state: State<AppState>) -> Result<i64, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT OR IGNORE INTO terms(text, kind, doc_id) SELECT DISTINCT tag, 'tag', NULL FROM doc_tags",
        [],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT OR IGNORE INTO terms(text, kind, doc_id)
         SELECT summary, 'summary', id FROM documents WHERE summary IS NOT NULL AND summary <> ''",
        [],
    )
    .map_err(|e| e.to_string())?;
    conn.query_row("SELECT COUNT(*) FROM terms WHERE embedded = 0", [], |r| r.get(0))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pending_terms(state: State<AppState>) -> Result<Vec<String>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare("SELECT text FROM terms WHERE embedded = 0 ORDER BY id")
        .map_err(|e| e.to_string())?;
    let v: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();
    Ok(v)
}

/// Register + return pending (un-embedded) term texts for a folder subtree.
/// Only AI-indexed documents contribute terms (they're the ones with tags/summary).
#[tauri::command]
pub fn pending_terms_for_folder(
    state: State<AppState>,
    folder_id: i64,
) -> Result<Vec<String>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let cte = "WITH RECURSIVE sub(id) AS (
        SELECT ?1 UNION ALL SELECT f.id FROM folders f JOIN sub ON f.parent_id = sub.id
    ), docs(id) AS (SELECT id FROM documents WHERE folder_id IN (SELECT id FROM sub))";

    conn.execute(
        &format!(
            "{cte} INSERT OR IGNORE INTO terms(text, kind, doc_id)
             SELECT DISTINCT tag, 'tag', NULL FROM doc_tags WHERE document_id IN (SELECT id FROM docs)"
        ),
        params![folder_id],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        &format!(
            "{cte} INSERT OR IGNORE INTO terms(text, kind, doc_id)
             SELECT summary, 'summary', id FROM documents
             WHERE id IN (SELECT id FROM docs) AND summary IS NOT NULL AND summary <> ''"
        ),
        params![folder_id],
    )
    .map_err(|e| e.to_string())?;

    let sql = format!(
        "{cte} SELECT DISTINCT t.text FROM terms t WHERE t.embedded = 0 AND (
            (t.kind = 'tag' AND t.text IN (SELECT tag FROM doc_tags WHERE document_id IN (SELECT id FROM docs)))
            OR (t.kind = 'summary' AND t.doc_id IN (SELECT id FROM docs))
        )"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let v: Vec<String> = stmt
        .query_map(params![folder_id], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();
    Ok(v)
}

#[tauri::command]
pub fn list_embedded_tags(state: State<AppState>) -> Result<Vec<String>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare("SELECT text FROM terms WHERE kind = 'tag' AND embedded = 1")
        .map_err(|e| e.to_string())?;
    let v: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();
    Ok(v)
}

/// Embed one batch of term texts (called concurrently by the frontend).
#[tauri::command]
pub async fn embed_terms(state: State<'_, AppState>, texts: Vec<String>) -> Result<i64, String> {
    if texts.is_empty() {
        return Ok(0);
    }
    let (profile, dim) = {
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        let settings = load_ai_settings(&conn);
        let profile = active_profile(&settings)
            .ok_or_else(|| "未配置 AI:请到设置添加并激活一套配置".to_string())?;
        if profile.embed_model.trim().is_empty() {
            return Err("未配置 embedding 模型(请在设置里填 embed_model)".to_string());
        }
        (profile, settings.embed_dim)
    };

    let (embs, tokens) = fetch_embeddings(&profile, &texts, dim).await?;
    if embs.len() != texts.len() {
        return Err(format!("返回向量数量({})与输入({})不一致", embs.len(), texts.len()));
    }
    let actual_dim = embs.first().map(|e| e.len() as i64).unwrap_or(dim);
    if actual_dim == 0 {
        return Err("接口返回空向量".to_string());
    }

    let conn = state.db.lock().map_err(|e| e.to_string())?;
    ensure_vec_table(&conn, actual_dim)?;
    for (text, emb) in texts.iter().zip(embs.iter()) {
        let tid: Option<i64> = conn
            .query_row("SELECT id FROM terms WHERE text = ?1", params![text], |r| r.get(0))
            .optional()
            .ok()
            .flatten();
        let tid = match tid {
            Some(t) => t,
            None => continue,
        };
        let json = serde_json::to_string(emb).map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM vec_terms WHERE term_id = ?1", params![tid])
            .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO vec_terms(term_id, embedding) VALUES (?1, ?2)",
            params![tid, json],
        )
        .map_err(|e| e.to_string())?;
        conn.execute("UPDATE terms SET embedded = 1 WHERE id = ?1", params![tid])
            .map_err(|e| e.to_string())?;
    }
    Ok(tokens)
}

fn build_fts_match(q: &str) -> String {
    q.split_whitespace()
        .map(|w| w.replace('"', ""))
        .filter(|w| !w.is_empty())
        .map(|w| format!("\"{w}\""))
        .collect::<Vec<_>>()
        .join(" OR ")
}

fn rebuild_fts(conn: &Connection) -> Result<(), String> {
    conn.execute("DELETE FROM doc_fts", []).map_err(|e| e.to_string())?;
    let docs: Vec<(i64, String, Option<String>)> = {
        let mut stmt = conn
            .prepare("SELECT id, title, summary FROM documents")
            .map_err(|e| e.to_string())?;
        let v: Vec<_> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        v
    };
    for (id, title, summary) in docs {
        let tags: String = conn
            .query_row(
                "SELECT COALESCE(group_concat(tag, ' '), '') FROM doc_tags WHERE document_id = ?1",
                params![id],
                |r| r.get(0),
            )
            .unwrap_or_default();
        let body: String = conn
            .query_row(
                "SELECT content FROM versions WHERE document_id = ?1 ORDER BY created_at DESC, id DESC LIMIT 1",
                params![id],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten()
            .unwrap_or_default();
        conn.execute(
            "INSERT INTO doc_fts(title, summary, tags, body, doc_id) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![title, summary.unwrap_or_default(), tags, body, id],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn ensure_fts(conn: &Connection) -> Result<(), String> {
    let fc: i64 = conn
        .query_row("SELECT count(*) FROM doc_fts", [], |r| r.get(0))
        .unwrap_or(0);
    let dc: i64 = conn
        .query_row("SELECT count(*) FROM documents", [], |r| r.get(0))
        .unwrap_or(0);
    if fc != dc {
        rebuild_fts(conn)?;
    }
    Ok(())
}

/// Hybrid search: FTS5 (BM25) + vector KNN over term embeddings, fused with RRF.
#[tauri::command]
pub async fn search(
    state: State<'_, AppState>,
    query: String,
    limit: i64,
) -> Result<Vec<SearchHit>, String> {
    use std::collections::{HashMap, HashSet};
    let query = query.trim().to_string();
    if query.is_empty() {
        return Ok(Vec::new());
    }

    // FTS pass
    let fts_docs: Vec<i64> = {
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        ensure_fts(&conn)?;
        let m = build_fts_match(&query);
        if m.is_empty() {
            Vec::new()
        } else {
            let mut stmt = conn
                .prepare("SELECT doc_id FROM doc_fts WHERE doc_fts MATCH ?1 ORDER BY rank LIMIT 50")
                .map_err(|e| e.to_string())?;
            let v: Vec<i64> = stmt
                .query_map(params![m], |r| r.get::<_, i64>(0))
                .map_err(|e| e.to_string())?
                .filter_map(|r| r.ok())
                .collect();
            v
        }
    };

    // keywords/tags that connected a doc to the query (for display)
    let mut matched_map: HashMap<i64, Vec<String>> = HashMap::new();

    // vector pass (best-effort; falls back to FTS-only on any issue)
    let vec_docs: Vec<i64> = {
        let prep = {
            let conn = state.db.lock().map_err(|e| e.to_string())?;
            let settings = load_ai_settings(&conn);
            let profile = active_profile(&settings);
            let has_vec = table_exists(&conn, "vec_terms");
            (profile, settings.embed_dim, has_vec)
        };
        match prep {
            (Some(p), dim, true) if !p.embed_model.trim().is_empty() => {
                match fetch_embeddings(&p, &[query.clone()], dim).await {
                    Ok((embs, _)) if !embs.is_empty() => {
                        let conn = state.db.lock().map_err(|e| e.to_string())?;
                        let json = serde_json::to_string(&embs[0]).map_err(|e| e.to_string())?;
                        let term_ids: Vec<i64> = {
                            let mut stmt = conn
                                .prepare("SELECT term_id FROM vec_terms WHERE embedding MATCH ?1 AND k = 50 ORDER BY distance")
                                .map_err(|e| e.to_string())?;
                            let v: Vec<i64> = stmt
                                .query_map(params![json], |r| r.get::<_, i64>(0))
                                .map_err(|e| e.to_string())?
                                .filter_map(|r| r.ok())
                                .collect();
                            v
                        };
                        let mut docs = Vec::new();
                        let mut seen = HashSet::new();
                        for tid in term_ids {
                            let row: Option<(String, String, Option<i64>)> = conn
                                .query_row(
                                    "SELECT kind, text, doc_id FROM terms WHERE id = ?1",
                                    params![tid],
                                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                                )
                                .optional()
                                .ok()
                                .flatten();
                            let (kind, text, doc_id) = match row {
                                Some(x) => x,
                                None => continue,
                            };
                            if kind == "summary" {
                                if let Some(d) = doc_id {
                                    if seen.insert(d) {
                                        docs.push(d);
                                    }
                                }
                            } else {
                                let ds: Vec<i64> = {
                                    let mut s = conn
                                        .prepare("SELECT document_id FROM doc_tags WHERE tag = ?1")
                                        .map_err(|e| e.to_string())?;
                                    let v: Vec<i64> = s
                                        .query_map(params![text], |r| r.get::<_, i64>(0))
                                        .map_err(|e| e.to_string())?
                                        .filter_map(|r| r.ok())
                                        .collect();
                                    v
                                };
                                for d in ds {
                                    matched_map.entry(d).or_default().push(text.clone());
                                    if seen.insert(d) {
                                        docs.push(d);
                                    }
                                }
                            }
                        }
                        docs
                    }
                    _ => Vec::new(),
                }
            }
            _ => Vec::new(),
        }
    };

    // RRF fusion
    let mut score: HashMap<i64, f64> = HashMap::new();
    for (r, d) in fts_docs.iter().enumerate() {
        *score.entry(*d).or_insert(0.0) += 1.0 / (60.0 + r as f64 + 1.0);
    }
    for (r, d) in vec_docs.iter().enumerate() {
        *score.entry(*d).or_insert(0.0) += 1.0 / (60.0 + r as f64 + 1.0);
    }
    let mut ranked: Vec<(i64, f64)> = score.into_iter().collect();
    ranked.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    ranked.truncate(limit.max(1) as usize);

    let fts_set: HashSet<i64> = fts_docs.iter().copied().collect();
    let vec_set: HashSet<i64> = vec_docs.iter().copied().collect();
    let qwords: Vec<String> = query.split_whitespace().map(|w| w.to_lowercase()).collect();

    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let mut hits = Vec::new();
    for (doc_id, sc) in ranked {
        let row: Option<(String, Option<String>, Option<i64>)> = conn
            .query_row(
                "SELECT title, summary, folder_id FROM documents WHERE id = ?1",
                params![doc_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .ok()
            .flatten();
        if let Some((title, summary, folder_id)) = row {
            let source = match (fts_set.contains(&doc_id), vec_set.contains(&doc_id)) {
                (true, true) => "both",
                (false, true) => "vector",
                _ => "keyword",
            };
            // matched keywords: vector-matched tags + tags containing a query word
            let mut matched: Vec<String> = Vec::new();
            let mut seen_kw: HashSet<String> = HashSet::new();
            if let Some(v) = matched_map.get(&doc_id) {
                for t in v {
                    if seen_kw.insert(t.to_lowercase()) {
                        matched.push(t.clone());
                    }
                }
            }
            if !qwords.is_empty() {
                let tags: Vec<String> = {
                    let mut s = conn
                        .prepare("SELECT tag FROM doc_tags WHERE document_id = ?1")
                        .map_err(|e| e.to_string())?;
                    let v: Vec<String> = s
                        .query_map(params![doc_id], |r| r.get::<_, String>(0))
                        .map_err(|e| e.to_string())?
                        .filter_map(|r| r.ok())
                        .collect();
                    v
                };
                for t in tags {
                    let tl = t.to_lowercase();
                    if qwords.iter().any(|w| tl.contains(w)) && seen_kw.insert(tl) {
                        matched.push(t);
                    }
                }
            }
            matched.truncate(8);
            hits.push(SearchHit {
                doc_id,
                title,
                snippet: summary.unwrap_or_default(),
                score: sc,
                folder_id,
                source: source.to_string(),
                matched,
            });
        }
    }
    Ok(hits)
}

// ---------------------------------------------------------------------------
// AI organize: propose a folder plan, refine via chat, apply
// ---------------------------------------------------------------------------

const ORGANIZE_SYSTEM_PROMPT: &str = "You are a librarian. Organize the given markdown documents into a clear folder tree that satisfies the user's requirement. Respond with ONLY a JSON object: {\"folders\":[{\"id\":\"f1\",\"name\":\"concise folder name\",\"description\":\"one short sentence\",\"parent\":null,\"doc_ids\":[1,2]}]}. Rules: every document id must appear in exactly one folder; use parent (referencing another folder's id) to nest; keep the tree shallow and names concise; reply in the documents' language. Output JSON only — no prose, no code fences.";

const ORGANIZE_CHAT_SYSTEM_PROMPT: &str = "You are refining a folder organization plan. The user gives the current plan JSON, the available documents (id: title), and an instruction. Apply the instruction (add/remove/rename folders, move documents, etc.) and respond with ONLY a JSON object: {\"reply\":\"a short reply in the user's language\",\"plan\":{\"folders\":[{\"id\":\"f1\",\"name\":\"...\",\"description\":\"...\",\"parent\":null,\"doc_ids\":[1]}]}}. Keep document ids valid. Output JSON only — no code fences.";

/// Strip code fences and isolate the outermost JSON object.
fn extract_json(raw: &str) -> &str {
    let mut s = raw.trim();
    if let Some(rest) = s.strip_prefix("```json") {
        s = rest;
    } else if let Some(rest) = s.strip_prefix("```") {
        s = rest;
    }
    s = s.trim_end_matches("```").trim();
    match (s.find('{'), s.rfind('}')) {
        (Some(a), Some(b)) if b > a => &s[a..=b],
        _ => s,
    }
}

/// Generic chat completion (OpenAI or Anthropic), used by the organizer.
async fn llm_chat(
    profile: &AiProfile,
    system: &str,
    messages: &[ChatMessage],
    max_tokens: i64,
) -> Result<(String, i64), String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(180))
        .connect_timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| e.to_string())?;
    let base = profile.base_url.trim_end_matches('/');
    if profile.format == "anthropic" {
        let msgs: Vec<Value> = messages
            .iter()
            .map(|m| json!({ "role": m.role, "content": m.content }))
            .collect();
        let body = json!({ "model": profile.model, "max_tokens": max_tokens, "system": system, "messages": msgs });
        let resp = client
            .post(format!("{base}/v1/messages"))
            .header("x-api-key", &profile.api_key)
            .header("anthropic-version", "2023-06-01")
            .json(&body)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let v = resp_to_json(resp).await?;
        let text = v["content"][0]["text"].as_str().unwrap_or("").to_string();
        let tokens = v["usage"]["input_tokens"].as_i64().unwrap_or(0)
            + v["usage"]["output_tokens"].as_i64().unwrap_or(0);
        Ok((text, tokens))
    } else {
        let mut msgs: Vec<Value> = vec![json!({ "role": "system", "content": system })];
        for m in messages {
            msgs.push(json!({ "role": m.role, "content": m.content }));
        }
        let body = json!({ "model": profile.model, "temperature": 0.2, "messages": msgs });
        let resp = client
            .post(format!("{base}/chat/completions"))
            .bearer_auth(&profile.api_key)
            .json(&body)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let v = resp_to_json(resp).await?;
        let text = v["choices"][0]["message"]["content"]
            .as_str()
            .unwrap_or("")
            .to_string();
        let tokens = v["usage"]["total_tokens"].as_i64().unwrap_or(0);
        Ok((text, tokens))
    }
}

/// Indexed documents in the 未整理 pool (loose files + un-organized folders).
fn organize_candidates(
    conn: &Connection,
) -> Result<Vec<(i64, String, Option<String>, String)>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT d.id, d.title, d.summary,
                COALESCE((SELECT group_concat(tag, ', ') FROM doc_tags t WHERE t.document_id = d.id), '')
             FROM documents d
             WHERE d.indexed_at IS NOT NULL
               AND (d.folder_id IS NULL OR d.folder_id IN (SELECT id FROM folders WHERE organized = 0))
             ORDER BY d.id LIMIT 200",
        )
        .map_err(|e| e.to_string())?;
    let v: Vec<_> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();
    Ok(v)
}

fn parse_plan(raw: &str) -> Result<OrganizePlan, String> {
    serde_json::from_str(extract_json(raw)).map_err(|e| {
        let snip: String = raw.chars().take(200).collect();
        format!("方案解析失败: {e}; 原始: {snip}")
    })
}

#[tauri::command]
pub async fn organize_plan(
    state: State<'_, AppState>,
    requirements: String,
) -> Result<OrganizeResult, String> {
    let (profile, cands) = {
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        let settings = load_ai_settings(&conn);
        let profile = active_profile(&settings)
            .ok_or_else(|| "未配置 AI:请到设置添加并激活一套配置".to_string())?;
        let cands = organize_candidates(&conn)?;
        (profile, cands)
    };
    if cands.is_empty() {
        return Err("没有已索引的未整理文档可整理(先做 AI 分析)".to_string());
    }
    let doc_count = cands.len() as i64;
    let block = cands
        .iter()
        .map(|(id, title, summary, tags)| {
            let s: String = summary.clone().unwrap_or_default().chars().take(120).collect();
            format!("- id={id} | 标题: {title} | 标签: {tags} | 摘要: {s}")
        })
        .collect::<Vec<_>>()
        .join("\n");
    let user = format!("整理要求:\n{requirements}\n\n待整理文档(共{doc_count}篇):\n{block}");
    let (raw, tokens) = llm_chat(
        &profile,
        ORGANIZE_SYSTEM_PROMPT,
        &[ChatMessage { role: "user".into(), content: user }],
        4096,
    )
    .await?;
    let plan = parse_plan(&raw)?;
    Ok(OrganizeResult { plan, tokens, doc_count })
}

#[tauri::command]
pub async fn organize_chat(
    state: State<'_, AppState>,
    plan: OrganizePlan,
    history: Vec<ChatMessage>,
    message: String,
) -> Result<OrganizeChatResult, String> {
    let (profile, doc_lines) = {
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        let settings = load_ai_settings(&conn);
        let profile = active_profile(&settings)
            .ok_or_else(|| "未配置 AI:请到设置添加并激活一套配置".to_string())?;
        let cands = organize_candidates(&conn)?;
        let lines = cands
            .iter()
            .map(|(id, title, _, _)| format!("id={id}: {title}"))
            .collect::<Vec<_>>()
            .join("\n");
        (profile, lines)
    };
    let plan_json = serde_json::to_string(&plan).map_err(|e| e.to_string())?;
    let mut msgs = history;
    msgs.push(ChatMessage {
        role: "user".into(),
        content: format!(
            "当前方案 JSON:\n{plan_json}\n\n可用文档(id: 标题):\n{doc_lines}\n\n我的指令:\n{message}"
        ),
    });
    let (raw, tokens) = llm_chat(&profile, ORGANIZE_CHAT_SYSTEM_PROMPT, &msgs, 4096).await?;

    #[derive(serde::Deserialize, Default)]
    struct ChatParsed {
        #[serde(default)]
        reply: String,
        #[serde(default)]
        plan: OrganizePlan,
    }
    let parsed: ChatParsed = serde_json::from_str(extract_json(&raw)).map_err(|e| {
        let snip: String = raw.chars().take(200).collect();
        format!("回复解析失败: {e}; 原始: {snip}")
    })?;
    Ok(OrganizeChatResult {
        reply: parsed.reply,
        plan: parsed.plan,
        tokens,
    })
}

/// Apply a plan: build the folder tree under a new organized root named `name`,
/// then move each document into its assigned folder.
#[tauri::command]
pub fn apply_organize(
    state: State<AppState>,
    name: String,
    plan: OrganizePlan,
) -> Result<(), String> {
    use std::collections::HashMap;
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let (root_id, _) = get_or_create_folder(&conn, &name, None, true)?;

    let mut map: HashMap<String, i64> = HashMap::new();
    let mut remaining: Vec<&PlanFolder> = plan.folders.iter().collect();
    loop {
        let before = remaining.len();
        let mut still = Vec::new();
        for pf in remaining {
            let parent_real = match &pf.parent {
                None => Some(root_id),
                Some(pid) => map.get(pid).copied(),
            };
            match parent_real {
                Some(par) => {
                    let (fid, _) = get_or_create_folder(&conn, &pf.name, Some(par), true)?;
                    map.insert(pf.id.clone(), fid);
                    for d in &pf.doc_ids {
                        let _ = conn.execute(
                            "UPDATE documents SET folder_id = ?1 WHERE id = ?2",
                            params![fid, d],
                        );
                    }
                }
                None => still.push(pf),
            }
        }
        remaining = still;
        if remaining.is_empty() || remaining.len() == before {
            break;
        }
    }
    // orphans (unresolved parent) attach to the root
    for pf in remaining {
        let (fid, _) = get_or_create_folder(&conn, &pf.name, Some(root_id), true)?;
        for d in &pf.doc_ids {
            let _ = conn.execute(
                "UPDATE documents SET folder_id = ?1 WHERE id = ?2",
                params![fid, d],
            );
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// tests — exercise the core version-tracking logic without the Tauri runtime
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;
    use std::path::{Path, PathBuf};

    fn mem_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn
    }

    fn temp_path(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("tracedown_test_{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join(name)
    }

    fn write_file(path: &Path, content: &str) {
        let mut f = std::fs::File::create(path).unwrap();
        f.write_all(content.as_bytes()).unwrap();
    }

    fn version_content(conn: &Connection, version_id: i64) -> String {
        conn.query_row(
            "SELECT content FROM versions WHERE id = ?1",
            params![version_id],
            |r| r.get::<_, String>(0),
        )
        .unwrap()
    }

    #[test]
    fn import_seeds_first_version() {
        let conn = mem_db();
        let p = temp_path("note.md");
        write_file(&p, "# hello");
        let doc = import_one(&conn, &p.to_string_lossy(), None).unwrap();
        assert!(doc.tracking_enabled);
        assert_eq!(doc.version_count, 1);
    }

    #[test]
    fn refresh_saves_only_on_change() {
        let conn = mem_db();
        let p = temp_path("note.md");
        write_file(&p, "# hello");
        let doc = import_one(&conn, &p.to_string_lossy(), None).unwrap();

        // identical content -> no new version
        assert!(matches!(
            do_refresh(&conn, doc.id).unwrap(),
            RefreshStatus::Unchanged
        ));
        assert_eq!(load_document(&conn, doc.id).unwrap().version_count, 1);

        // changed content -> new timestamped version
        write_file(&p, "# hello\n\nmore text");
        assert!(matches!(
            do_refresh(&conn, doc.id).unwrap(),
            RefreshStatus::Changed { .. }
        ));
        let doc = load_document(&conn, doc.id).unwrap();
        assert_eq!(doc.version_count, 2);

        // newest snapshot holds the new content
        let versions = load_versions(&conn, doc.id).unwrap();
        assert_eq!(version_content(&conn, versions[0].id), "# hello\n\nmore text");
    }

    #[test]
    fn dedup_on_path() {
        let conn = mem_db();
        let p = temp_path("note.md");
        write_file(&p, "x");
        let a = import_one(&conn, &p.to_string_lossy(), None).unwrap();
        let b = import_one(&conn, &p.to_string_lossy(), None).unwrap();
        assert_eq!(a.id, b.id);
    }

    #[test]
    fn over_100mb_abandons_tracking() {
        let conn = mem_db();
        let p = temp_path("big.md");
        write_file(&p, "x");
        // grow to just over the cap (sparse file — cheap on APFS).
        std::fs::OpenOptions::new()
            .write(true)
            .open(&p)
            .unwrap()
            .set_len(MAX_TRACK_BYTES + 1)
            .unwrap();

        let doc = import_one(&conn, &p.to_string_lossy(), None).unwrap();
        assert!(!doc.tracking_enabled);
        assert_eq!(doc.version_count, 0);
        assert!(matches!(
            do_refresh(&conn, doc.id).unwrap(),
            RefreshStatus::TooLarge { .. }
        ));
    }

    #[test]
    fn directory_import_prunes_empty_folders() {
        let conn = mem_db();
        let root = temp_path("tree"); // <uniq>/tree (parent already exists)
        std::fs::create_dir_all(root.join("sub1")).unwrap();
        std::fs::create_dir_all(root.join("empty")).unwrap();
        std::fs::create_dir_all(root.join("deep/inner")).unwrap();
        write_file(&root.join("top.md"), "t");
        write_file(&root.join("sub1/a.md"), "a");
        write_file(&root.join("deep/inner/b.md"), "b");
        write_file(&root.join("empty/notes.txt"), "x"); // not markdown -> pruned

        let sum = import_directory_inner(&conn, &root.to_string_lossy(), None).unwrap();
        assert_eq!(sum.documents_imported, 3);
        // tree + sub1 + deep + deep/inner = 4 ; "empty" never created
        assert_eq!(sum.folders_created, 4);

        let empty_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM folders WHERE name = 'empty'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(empty_count, 0);
    }
}
