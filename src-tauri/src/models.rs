use serde::{Deserialize, Serialize};

/// Max file size we will track versions for. Files larger than this are still
/// browsable but version tracking is abandoned ("文件过大,放弃追踪").
pub const MAX_TRACK_BYTES: u64 = 100 * 1024 * 1024; // 100 MB

/// A virtual folder living entirely in the app database. Independent of where
/// the underlying markdown files actually sit on disk.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Folder {
    pub id: i64,
    pub name: String,
    pub parent_id: Option<i64>,
    /// false = lives in the "未整理" inbox; true = the user has organized it.
    pub organized: bool,
    pub created_at: i64,
}

/// A markdown document tracked by the library. We store a *reference* to the
/// file on disk (`source_path`) plus tracking metadata; content snapshots live
/// in the `versions` table.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Document {
    pub id: i64,
    pub title: String,
    pub source_path: String,
    pub folder_id: Option<i64>,
    pub latest_hash: Option<String>,
    pub size_bytes: i64,
    /// false once the file crosses MAX_TRACK_BYTES.
    pub tracking_enabled: bool,
    /// true when the referenced file is missing on disk.
    pub missing: bool,
    pub version_count: i64,
    /// AI index info (null/empty when not yet indexed).
    pub summary: Option<String>,
    pub indexed_at: Option<i64>,
    pub index_tokens: i64,
    pub tag_count: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Lightweight version row (no content) for timelines.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VersionMeta {
    pub id: i64,
    pub document_id: i64,
    pub content_hash: String,
    pub size_bytes: i64,
    pub created_at: i64,
}

/// Result of a refresh/open: did the on-disk file change since last snapshot?
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum RefreshStatus {
    /// A new version was saved (file content differed from latest snapshot).
    Changed { version_id: i64, created_at: i64 },
    /// On-disk content matches the latest snapshot; nothing saved.
    Unchanged,
    /// File exceeds MAX_TRACK_BYTES; tracking abandoned for this document.
    TooLarge { size_bytes: i64 },
    /// The referenced file no longer exists on disk.
    Missing,
}

/// An AI provider profile (OpenAI-compatible or Anthropic).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiProfile {
    pub id: String,
    pub name: String,
    /// "openai" | "anthropic"
    pub format: String,
    pub base_url: String,
    pub model: String,
    pub api_key: String,
    /// embeddings model (OpenAI-style /v1/embeddings); empty disables vectors
    #[serde(default)]
    pub embed_model: String,
    /// optional embeddings endpoint override (falls back to base_url)
    #[serde(default)]
    pub embed_base_url: String,
    /// optional embeddings key override (falls back to api_key)
    #[serde(default)]
    pub embed_api_key: String,
}

fn default_concurrency() -> i64 {
    3
}
fn default_embed_batch() -> i64 {
    128
}
fn default_embed_concurrency() -> i64 {
    8
}
fn default_embed_dim() -> i64 {
    1024
}

/// Persisted AI settings.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiSettings {
    #[serde(default)]
    pub profiles: Vec<AiProfile>,
    #[serde(default)]
    pub active_id: Option<String>,
    #[serde(default)]
    pub auto_analyze: bool,
    /// max documents indexed (tagged) in parallel
    #[serde(default = "default_concurrency")]
    pub concurrency: i64,
    /// keywords/summaries sent per embeddings API call
    #[serde(default = "default_embed_batch")]
    pub embed_batch: i64,
    /// parallel embeddings API calls
    #[serde(default = "default_embed_concurrency")]
    pub embed_concurrency: i64,
    /// requested embedding dimension
    #[serde(default = "default_embed_dim")]
    pub embed_dim: i64,
}

impl Default for AiSettings {
    fn default() -> Self {
        Self {
            profiles: Vec::new(),
            active_id: None,
            auto_analyze: false,
            concurrency: default_concurrency(),
            embed_batch: default_embed_batch(),
            embed_concurrency: default_embed_concurrency(),
            embed_dim: default_embed_dim(),
        }
    }
}

/// Result of indexing one document.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnalyzeResult {
    pub summary: String,
    pub tags: Vec<String>,
    pub tokens: i64,
}

/// AI index info for a single document.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DocIndex {
    pub summary: Option<String>,
    pub tags: Vec<String>,
    pub indexed_at: Option<i64>,
    pub index_tokens: i64,
}

/// A proposed folder in an AI organization plan.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlanFolder {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub parent: Option<String>,
    #[serde(default)]
    pub doc_ids: Vec<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct OrganizePlan {
    #[serde(default)]
    pub folders: Vec<PlanFolder>,
}

/// Result of generating an organization plan.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrganizeResult {
    pub plan: OrganizePlan,
    pub tokens: i64,
    pub doc_count: i64,
}

/// Result of a chat refinement turn.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrganizeChatResult {
    pub reply: String,
    pub plan: OrganizePlan,
    pub tokens: i64,
}

/// A chat message (role = "user" | "assistant").
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

/// One hybrid-search result.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchHit {
    pub doc_id: i64,
    pub title: String,
    pub snippet: String,
    pub score: f64,
    pub folder_id: Option<i64>,
    /// "keyword" | "vector" | "both"
    pub source: String,
    /// keywords/tags that connected this doc to the query
    pub matched: Vec<String>,
}

/// A node in the knowledge graph (a document or a tag).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GraphNode {
    pub id: String,
    /// "doc" | "tag"
    pub kind: String,
    pub label: String,
    pub summary: Option<String>,
    pub doc_id: Option<i64>,
}

/// An edge: doc—tag membership, or doc→doc markdown link.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GraphEdge {
    pub source: String,
    pub target: String,
    /// "tag" | "link"
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Graph {
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
}

/// Result of importing a directory tree.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportSummary {
    pub folders_created: i64,
    pub documents_imported: i64,
    pub skipped: i64,
}

/// Payload returned when opening a document for viewing.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OpenResult {
    pub document: Document,
    pub refresh: RefreshStatus,
    /// Current on-disk content. `None` for too-large or missing files (the UI
    /// can request a capped preview explicitly via `read_raw`).
    pub content: Option<String>,
    pub versions: Vec<VersionMeta>,
}
