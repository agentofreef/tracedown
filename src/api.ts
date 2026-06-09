import { invoke } from "@tauri-apps/api/core";

// ---- types (mirror src-tauri/src/models.rs) -------------------------------

export interface Folder {
  id: number;
  name: string;
  parent_id: number | null;
  /** false = in the 未整理 inbox; true = organized */
  organized: boolean;
  created_at: number;
}

export interface Document {
  id: number;
  title: string;
  source_path: string;
  folder_id: number | null;
  latest_hash: string | null;
  size_bytes: number;
  tracking_enabled: boolean;
  missing: boolean;
  version_count: number;
  summary: string | null;
  indexed_at: number | null;
  index_tokens: number;
  tag_count: number;
  created_at: number;
  updated_at: number;
}

export interface VersionMeta {
  id: number;
  document_id: number;
  content_hash: string;
  size_bytes: number;
  created_at: number;
}

export type RefreshStatus =
  | { status: "changed"; version_id: number; created_at: number }
  | { status: "unchanged" }
  | { status: "too_large"; size_bytes: number }
  | { status: "missing" };

export interface OpenResult {
  document: Document;
  refresh: RefreshStatus;
  content: string | null;
  versions: VersionMeta[];
}

export interface ImportSummary {
  folders_created: number;
  documents_imported: number;
  skipped: number;
}

// ---- documents ------------------------------------------------------------

export const importPaths = (paths: string[], folderId: number | null) =>
  invoke<Document[]>("import_paths", { paths, folderId });

export const importDirectory = (path: string, parentId: number | null) =>
  invoke<ImportSummary>("import_directory", { path, parentId });

/** Each path may be a file or a directory. */
export const importMixed = (paths: string[], parentId: number | null) =>
  invoke<ImportSummary>("import_mixed", { paths, parentId });

export const listAllDocuments = () =>
  invoke<Document[]>("list_all_documents");

/** folderId === null means uncategorized documents */
export const listDocuments = (folderId: number | null) =>
  invoke<Document[]>("list_documents", { folderId });

export const getDocument = (docId: number) =>
  invoke<Document>("get_document", { docId });

/** All documents in a folder and every descendant subfolder. */
export const listDocumentsRecursive = (folderId: number) =>
  invoke<Document[]>("list_documents_recursive", { folderId });

export const moveDocument = (docId: number, folderId: number | null) =>
  invoke<void>("move_document", { docId, folderId });

export const renameDocument = (docId: number, title: string) =>
  invoke<void>("rename_document", { docId, title });

export const deleteDocument = (docId: number) =>
  invoke<void>("delete_document", { docId });

export const openDocument = (docId: number) =>
  invoke<OpenResult>("open_document", { docId });

export const refreshDocument = (docId: number) =>
  invoke<RefreshStatus>("refresh_document", { docId });

export const readRaw = (docId: number, maxBytes: number | null) =>
  invoke<string>("read_raw", { docId, maxBytes });

// ---- versions -------------------------------------------------------------

export const listVersions = (docId: number) =>
  invoke<VersionMeta[]>("list_versions", { docId });

export const getVersionContent = (versionId: number) =>
  invoke<string>("get_version_content", { versionId });

export const exportVersion = (versionId: number, destPath: string) =>
  invoke<void>("export_version", { versionId, destPath });

// ---- folders --------------------------------------------------------------

export const listFolders = () => invoke<Folder[]>("list_folders");

export const createFolder = (
  name: string,
  parentId: number | null,
  organized: boolean,
) => invoke<Folder>("create_folder", { name, parentId, organized });

export const setFolderOrganized = (id: number, organized: boolean) =>
  invoke<void>("set_folder_organized", { id, organized });

export const renameFolder = (id: number, name: string) =>
  invoke<void>("rename_folder", { id, name });

export const deleteFolder = (id: number) =>
  invoke<void>("delete_folder", { id });

// ---- AI indexing ----------------------------------------------------------

export interface AiProfile {
  id: string;
  name: string;
  format: "openai" | "anthropic";
  base_url: string;
  model: string;
  api_key: string;
  embed_model: string;
  embed_base_url: string;
  embed_api_key: string;
}

export interface AiSettings {
  profiles: AiProfile[];
  active_id: string | null;
  auto_analyze: boolean;
  concurrency: number;
  embed_batch: number;
  embed_concurrency: number;
  embed_dim: number;
}

export interface SearchHit {
  doc_id: number;
  title: string;
  snippet: string;
  score: number;
  folder_id: number | null;
  source: "keyword" | "vector" | "both";
  matched: string[];
}

export interface AnalyzeResult {
  summary: string;
  tags: string[];
  tokens: number;
}

export interface DocIndex {
  summary: string | null;
  tags: string[];
  indexed_at: number | null;
  index_tokens: number;
}

export const getAiSettings = () => invoke<AiSettings>("get_ai_settings");

export const saveAiSettings = (settings: AiSettings) =>
  invoke<void>("save_ai_settings", { settings });

export const aiListModels = (format: string, baseUrl: string, apiKey: string) =>
  invoke<string[]>("ai_list_models", { format, baseUrl, apiKey });

export const aiTest = (
  format: string,
  baseUrl: string,
  apiKey: string,
  model: string,
) => invoke<string>("ai_test", { format, baseUrl, apiKey, model });

export const getDocTags = (docId: number) =>
  invoke<DocIndex>("get_doc_tags", { docId });

export const analyzeDocument = (docId: number) =>
  invoke<AnalyzeResult>("analyze_document", { docId });

// ---- knowledge graph ------------------------------------------------------

export interface GraphNode {
  id: string;
  kind: "doc" | "tag";
  label: string;
  summary: string | null;
  doc_id: number | null;
}

export interface GraphEdge {
  source: string;
  target: string;
  kind: "tag" | "link";
}

export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export const getGraph = () => invoke<Graph>("get_graph");

// ---- embeddings + hybrid search ------------------------------------------

export const syncTerms = () => invoke<number>("sync_terms");
export const pendingTerms = () => invoke<string[]>("pending_terms");
export const pendingTermsForFolder = (folderId: number) =>
  invoke<string[]>("pending_terms_for_folder", { folderId });
export const listEmbeddedTags = () => invoke<string[]>("list_embedded_tags");
export const embedTerms = (texts: string[]) =>
  invoke<number>("embed_terms", { texts });
export const search = (query: string, limit: number) =>
  invoke<SearchHit[]>("search", { query, limit });

// ---- AI organize ----------------------------------------------------------

export interface PlanFolder {
  id: string;
  name: string;
  description: string;
  parent: string | null;
  doc_ids: number[];
}

export interface OrganizePlan {
  folders: PlanFolder[];
}

export interface OrganizeResult {
  plan: OrganizePlan;
  tokens: number;
  doc_count: number;
}

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface OrganizeChatResult {
  reply: string;
  plan: OrganizePlan;
  tokens: number;
}

export const organizePlan = (requirements: string) =>
  invoke<OrganizeResult>("organize_plan", { requirements });

export const organizeChat = (
  plan: OrganizePlan,
  history: ChatMessage[],
  message: string,
) => invoke<OrganizeChatResult>("organize_chat", { plan, history, message });

export const applyOrganize = (name: string, plan: OrganizePlan) =>
  invoke<void>("apply_organize", { name, plan });
