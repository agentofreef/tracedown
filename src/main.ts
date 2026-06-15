import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import "katex/dist/katex.min.css";

import * as api from "./api";
import type {
  Document,
  Folder,
  OpenResult,
  VersionMeta,
  AiSettings,
  DocIndex,
  Graph,
  GraphNode,
  OrganizePlan,
  PlanFolder,
  ChatMessage,
} from "./api";
import { renderMarkdown, enhanceMermaid } from "./markdown";
import { updateAsciiBg } from "./asciiBg";
import {
  icImport,
  icFolderImport,
  icFolderPlus,
  icInbox,
  icOrganized,
  icFile,
  icFolder,
  icChevron,
  icGraph,
  icSearch,
  icRefresh,
  icHistory,
  icExpand,
  icSettings,
  icPanelCollapse,
  icPanelExpand,
  icCollapseAll,
  icColumns,
  brandMark,
} from "./icons";

// ---------------------------------------------------------------------------
// theme: data-style (cyber | minimal) x data-mode (light | dark)
// ---------------------------------------------------------------------------

type Style = "cyber" | "minimal";
type Mode = "light" | "dark";

const getStyle = (): Style =>
  (document.documentElement.dataset.style as Style) || "cyber";
const getMode = (): Mode =>
  (document.documentElement.dataset.mode as Mode) || "light";
const isDark = (): boolean => getMode() === "dark";

function applyTheme(style: Style, mode: Mode): void {
  const root = document.documentElement;
  root.dataset.style = style;
  root.dataset.mode = mode;
  localStorage.setItem("td-style", style);
  localStorage.setItem("td-mode", mode);
  // The dynamic ASCII background only runs in cyber-industrial + dark.
  updateAsciiBg(style === "cyber" && mode === "dark");
}

// ---------------------------------------------------------------------------
// small utils
// ---------------------------------------------------------------------------

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el as T;
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtTime(ms: number): string {
  return new Date(ms).toLocaleString();
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

let toastTimer: number | undefined;
function toast(msg: string): void {
  const t = byId("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.classList.add("hidden"), 2400);
}

// WKWebView (macOS) ignores window.prompt/confirm, so we use in-app modals.
function promptModal(title: string, value = ""): Promise<string | null> {
  return new Promise((resolve) => {
    const ov = document.createElement("div");
    ov.className = "modal-overlay";
    ov.innerHTML = `
      <div class="modal">
        <div class="modal-title">${esc(title)}</div>
        <input class="modal-input" type="text" />
        <div class="modal-actions">
          <button class="btn ghost" data-act="cancel">取消</button>
          <button class="btn primary" data-act="ok">确定</button>
        </div>
      </div>`;
    document.body.appendChild(ov);
    const input = ov.querySelector<HTMLInputElement>(".modal-input")!;
    input.value = value;
    const finish = (v: string | null) => {
      ov.remove();
      resolve(v);
    };
    const submit = () => finish(input.value.trim() || null);
    ov.querySelector<HTMLElement>('[data-act="ok"]')!.addEventListener("click", submit);
    ov.querySelector<HTMLElement>('[data-act="cancel"]')!.addEventListener("click", () => finish(null));
    ov.addEventListener("mousedown", (e) => {
      if (e.target === ov) finish(null);
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") submit();
      else if (e.key === "Escape") finish(null);
    });
    setTimeout(() => {
      input.focus();
      input.select();
    }, 0);
  });
}

function confirmModal(message: string): Promise<boolean> {
  return new Promise((resolve) => {
    const ov = document.createElement("div");
    ov.className = "modal-overlay";
    ov.innerHTML = `
      <div class="modal">
        <div class="modal-msg">${esc(message).replace(/\n/g, "<br>")}</div>
        <div class="modal-actions">
          <button class="btn ghost" data-act="cancel">取消</button>
          <button class="btn primary" data-act="ok">确定</button>
        </div>
      </div>`;
    document.body.appendChild(ov);
    const finish = (v: boolean) => {
      ov.remove();
      resolve(v);
    };
    ov.querySelector<HTMLElement>('[data-act="ok"]')!.addEventListener("click", () => finish(true));
    ov.querySelector<HTMLElement>('[data-act="cancel"]')!.addEventListener("click", () => finish(false));
    ov.addEventListener("mousedown", (e) => {
      if (e.target === ov) finish(false);
    });
  });
}

// ---------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------

interface State {
  folders: Folder[];
  /** all documents (the middle Explorer tree places them under their folders) */
  documents: Document[];
  selectedDocId: number | null;
  open: OpenResult | null;
  /** null = showing current/latest content; otherwise a historical version */
  viewingVersionId: number | null;
  versionContent: string | null;
  showHistory: boolean;
  fullscreen: boolean;
  /** sidebar minimized to an icon rail (does not disappear) */
  sidebarMin: boolean;
  /** middle file-list column hidden for immersive reading (only while a doc is open) */
  docListHidden: boolean;
  /** whether the indexed-AI info bar is expanded (collapsed by default per doc) */
  aiBarExpanded: boolean;
  /** folder ids whose children are expanded (collapsed by default) */
  expandedFolders: Set<number>;
  /** which collection the left activity bar has selected for the middle Explorer */
  activeSection: "inbox" | "organized";
  aiSettings: AiSettings | null;
  /** doc ids checked for batch indexing */
  selectedDocs: Set<number>;
  /** AI index info for the currently open document */
  openIndex: DocIndex | null;
  /** tag texts that already have an embedding */
  embeddedTags: Set<string>;
}

const state: State = {
  folders: [],
  documents: [],
  selectedDocId: null,
  open: null,
  viewingVersionId: null,
  versionContent: null,
  showHistory: false,
  fullscreen: false,
  sidebarMin: localStorage.getItem("td-sidebar-min") === "1",
  docListHidden: localStorage.getItem("td-doclist-hidden") === "1",
  aiBarExpanded: false,
  expandedFolders: new Set<number>(),
  activeSection:
    localStorage.getItem("td-active-section") === "organized" ? "organized" : "inbox",
  aiSettings: null,
  selectedDocs: new Set<number>(),
  openIndex: null,
  embeddedTags: new Set<string>(),
};

// settings-page editor working state
let editingProfileId: string | null = null;
let pulledModels: string[] = [];
let pullStatus: string | null = null;

const FORMAT_DEFAULT_URL: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
};

function fmtTokens(n: number): string {
  if (n < 10000) return String(n);
  if (n < 100000000) return `${(n / 10000).toFixed(1).replace(/\.0$/, "")}万`;
  return `${(n / 100000000).toFixed(2).replace(/\.?0+$/, "")}亿`;
}


// ---------------------------------------------------------------------------
// context menu
// ---------------------------------------------------------------------------

interface MenuItem {
  label: string;
  danger?: boolean;
  onClick?: () => void;
  children?: MenuItem[];
}

function showMenu(x: number, y: number, items: MenuItem[]): void {
  const menu = byId("context-menu");
  menu.innerHTML = "";
  for (const item of items) {
    const row = document.createElement("div");
    row.className = "menu-item" + (item.danger ? " danger" : "");
    row.textContent = item.label + (item.children ? "  >" : "");
    row.addEventListener("click", (e) => {
      e.stopPropagation();
      if (item.children) {
        showMenu(x, y, [{ label: "返回上级" }, ...item.children]);
      } else {
        hideMenu();
        item.onClick?.();
      }
    });
    menu.appendChild(row);
  }
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  menu.classList.remove("hidden");
}

function hideMenu(): void {
  byId("context-menu").classList.add("hidden");
}

document.addEventListener("click", hideMenu);

// Right-clicking anywhere in the app shows OUR styled menu, never the native
// WebKit one. Elements with their own context menu (tree rows, version rows)
// run first and call preventDefault — we detect that and don't override them.
// Editable fields keep the native menu so copy/paste still works there.
function defaultContextMenu(target: HTMLElement): MenuItem[] {
  const items: MenuItem[] = [];
  const sel = window.getSelection?.()?.toString().trim() ?? "";
  if (sel) {
    items.push({
      label: "复制",
      onClick: () => void navigator.clipboard.writeText(sel).catch(() => {}),
    });
  }
  if (state.open && target.closest("#viewer")) {
    items.push({ label: "刷新文档", onClick: () => void manualRefresh() });
    items.push({
      label: state.fullscreen ? "退出全屏" : "全屏预览",
      onClick: () => void toggleFullscreen(),
    });
  }
  items.push({ label: "搜索…", onClick: () => openSearch() });
  items.push({ label: "知识图谱", onClick: () => void openGraph() });
  items.push({ label: "导入文件", onClick: () => void importViaDialog() });
  items.push({ label: "设置", onClick: () => openSettings() });
  return items;
}

document.addEventListener("contextmenu", (e) => {
  const t = e.target as HTMLElement | null;
  if (!t) return;
  // keep the native menu inside editable fields (right-click paste etc.)
  if (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable) return;
  // a specific element handler already showed its own menu
  if (e.defaultPrevented) return;
  e.preventDefault();
  showMenu(e.clientX, e.clientY, defaultContextMenu(t));
});

// ---------------------------------------------------------------------------
// settings page (theme + AI configuration)
// ---------------------------------------------------------------------------

function openSettings(): void {
  if (state.aiSettings) {
    editingProfileId =
      state.aiSettings.active_id ?? state.aiSettings.profiles[0]?.id ?? null;
  }
  pulledModels = [];
  pullStatus = null;
  byId("settings-page").classList.remove("hidden");
  renderSettingsPage();
}

function closeSettings(): void {
  captureSettingsEditor();
  if (state.aiSettings) void api.saveAiSettings(state.aiSettings);
  byId("settings-page").classList.add("hidden");
}

/** Read the editor inputs back into the editing profile (preserve on re-render). */
function captureSettingsEditor(): void {
  const ai = state.aiSettings;
  if (!ai || !editingProfileId) return;
  const p = ai.profiles.find((x) => x.id === editingProfileId);
  const nameEl = document.getElementById("set-name") as HTMLInputElement | null;
  if (!p || !nameEl) return;
  p.name = nameEl.value.trim() || p.name;
  p.base_url = (byId("set-url") as HTMLInputElement).value.trim();
  p.api_key = (byId("set-key") as HTMLInputElement).value;
  p.model = (byId("set-model") as HTMLInputElement).value.trim();
  p.embed_model = (byId("set-embmodel") as HTMLInputElement).value.trim();
  p.embed_base_url = (byId("set-emburl") as HTMLInputElement).value.trim();
  p.embed_api_key = (byId("set-embkey") as HTMLInputElement).value;
}

function refreshSettings(): void {
  captureSettingsEditor();
  renderSettingsPage();
}

const seg = (segName: string, current: string, opts: [string, string][]) =>
  `<div class="seg" data-seg="${segName}">${opts
    .map(
      ([v, label]) =>
        `<button class="seg-btn${current === v ? " active" : ""}" data-val="${v}">${label}</button>`,
    )
    .join("")}</div>`;

function renderSettingsPage(): void {
  const page = byId("settings-page");
  const ai = state.aiSettings ?? {
    profiles: [],
    active_id: null,
    auto_analyze: false,
    concurrency: 3,
    embed_batch: 128,
    embed_concurrency: 8,
    embed_dim: 1024,
  };
  const editing = ai.profiles.find((p) => p.id === editingProfileId) ?? null;

  const profileRows = ai.profiles.length
    ? ai.profiles
        .map((p) => {
          const active = ai.active_id === p.id;
          const isEditing = p.id === editingProfileId ? " editing" : "";
          return `
          <div class="profile-row${isEditing}" data-pid="${p.id}">
            <button class="radio${active ? " on" : ""}" data-activate="${p.id}" title="设为当前使用"></button>
            <span class="profile-name">${esc(p.name || "未命名")}</span>
            <span class="profile-fmt">${p.format === "anthropic" ? "Anthropic" : "OpenAI"}</span>
            <button class="link-btn" data-del="${p.id}">删除</button>
          </div>`;
        })
        .join("")
    : '<div class="set-hint">还没有配置,点下方「新增配置」</div>';

  const editor = editing
    ? `
    <div class="set-editor">
      <input id="set-name" class="set-input" placeholder="名称(如 OpenAI / DeepSeek)" value="${esc(editing.name)}" />
      ${seg("fmt", editing.format, [["openai", "OpenAI 兼容"], ["anthropic", "Anthropic"]])}
      <input id="set-url" class="set-input" placeholder="${editing.format === "anthropic" ? "https://api.anthropic.com" : "https://api.openai.com/v1"}" value="${esc(editing.base_url)}" />
      <div class="set-key-row">
        <input id="set-key" class="set-input" type="password" placeholder="API Key" value="${esc(editing.api_key)}" />
        <button id="set-key-toggle" class="btn ghost" type="button">显示</button>
      </div>
      <div class="set-model-row">
        <input id="set-model" class="set-input" placeholder="Model(可手填,或点右侧拉取后从下拉选择)" value="${esc(editing.model)}" />
        <button id="set-pull" class="btn ghost">拉取模型</button>
      </div>
      ${
        pulledModels.length
          ? `<select id="set-model-select" class="set-input">
               <option value="">— 选择模型(共 ${pulledModels.length} 个) —</option>
               ${pulledModels
                 .map((m) => `<option value="${esc(m)}"${m === editing.model ? " selected" : ""}>${esc(m)}</option>`)
                 .join("")}
             </select>`
          : ""
      }
      <div class="set-subtitle">嵌入(向量,可选;留空不算向量)</div>
      <input id="set-embmodel" class="set-input" placeholder="Embedding 模型(如 text-embedding-3-small)" value="${esc(editing.embed_model)}" />
      <input id="set-emburl" class="set-input" placeholder="嵌入 Base URL(留空=用上面的)" value="${esc(editing.embed_base_url)}" />
      <input id="set-embkey" class="set-input" type="password" placeholder="嵌入 Key(留空=用上面的)" value="${esc(editing.embed_api_key)}" />
      ${pullStatus ? `<div class="set-status">${esc(pullStatus)}</div>` : ""}
      <div class="set-editor-actions">
        <button id="set-test" class="btn ghost">测试连接</button>
        <button id="set-save" class="btn primary">保存此配置</button>
      </div>
    </div>`
    : "";

  page.innerHTML = `
    <div class="settings-inner">
      <div class="settings-head">
        <span class="settings-title">设置</span>
        <button id="set-close" class="btn ghost">完成</button>
      </div>

      <div class="set-section">
        <div class="set-section-title">外观</div>
        <div class="set-row"><span>风格</span>${seg("style", getStyle(), [["cyber", "赛博工业"], ["minimal", "硅谷极简"]])}</div>
        <div class="set-row"><span>明暗</span>${seg("mode", getMode(), [["light", "白"], ["dark", "黑"]])}</div>
      </div>

      <div class="set-section">
        <div class="set-section-title">AI 索引</div>
        <div class="set-row"><span>导入后自动分析</span>${seg("auto", ai.auto_analyze ? "on" : "off", [["on", "开"], ["off", "关"]])}</div>
        <div class="set-row"><span>并发数(同时分析几篇)</span><input id="set-concurrency" class="set-num" type="number" min="1" value="${ai.concurrency}" /></div>
        <div class="set-row"><span>每批关键词数(每次 API)</span><input id="set-embbatch" class="set-num" type="number" min="1" value="${ai.embed_batch}" /></div>
        <div class="set-row"><span>嵌入并发(API 并行数)</span><input id="set-embconc" class="set-num" type="number" min="1" value="${ai.embed_concurrency}" /></div>
        <div class="set-row"><span>向量维度</span><input id="set-embdim" class="set-num" type="number" min="1" value="${ai.embed_dim}" /></div>
        <div class="set-row"><span>构建向量索引(嵌入关键词+摘要)</span><button id="set-buildvec" class="btn ghost">构建</button></div>
        <div class="set-subtitle">配置(多套可切换)</div>
        <div class="profile-list">${profileRows}</div>
        <button id="set-add" class="btn ghost">＋ 新增配置</button>
        ${editor}
      </div>
    </div>`;

  // theme segs
  page.querySelectorAll<HTMLElement>('[data-seg="style"] .seg-btn').forEach((b) =>
    b.addEventListener("click", () => {
      applyTheme(b.dataset.val as Style, getMode());
      refreshSettings();
    }),
  );
  page.querySelectorAll<HTMLElement>('[data-seg="mode"] .seg-btn').forEach((b) =>
    b.addEventListener("click", () => {
      applyTheme(getStyle(), b.dataset.val as Mode);
      refreshSettings();
    }),
  );
  // auto-analyze
  page.querySelectorAll<HTMLElement>('[data-seg="auto"] .seg-btn').forEach((b) =>
    b.addEventListener("click", () => {
      if (state.aiSettings) state.aiSettings.auto_analyze = b.dataset.val === "on";
      void persistAi();
      refreshSettings();
    }),
  );
  const numBind = (id: string, def: number, set: (v: number) => void) => {
    const el = document.getElementById(id) as HTMLInputElement | null;
    el?.addEventListener("change", () => {
      const v = Math.max(1, Math.floor(Number(el.value) || def));
      set(v);
      el.value = String(v);
      void persistAi();
    });
  };
  numBind("set-concurrency", 3, (v) => {
    if (state.aiSettings) state.aiSettings.concurrency = v;
  });
  numBind("set-embbatch", 128, (v) => {
    if (state.aiSettings) state.aiSettings.embed_batch = v;
  });
  numBind("set-embconc", 8, (v) => {
    if (state.aiSettings) state.aiSettings.embed_concurrency = v;
  });
  numBind("set-embdim", 1024, (v) => {
    if (state.aiSettings) state.aiSettings.embed_dim = v;
  });
  document.getElementById("set-buildvec")?.addEventListener("click", () => void buildEmbeddings());
  // format seg in editor
  page.querySelectorAll<HTMLElement>('[data-seg="fmt"] .seg-btn').forEach((b) =>
    b.addEventListener("click", () => {
      captureSettingsEditor();
      const p = state.aiSettings?.profiles.find((x) => x.id === editingProfileId);
      if (p) {
        const fmt = b.dataset.val as "openai" | "anthropic";
        const known = Object.values(FORMAT_DEFAULT_URL);
        // only auto-set the URL if it's empty or still a known default,
        // so a custom URL the user typed is never clobbered.
        if (!p.base_url || known.includes(p.base_url)) {
          p.base_url = FORMAT_DEFAULT_URL[fmt];
        }
        p.format = fmt;
      }
      pulledModels = [];
      pullStatus = null;
      renderSettingsPage();
    }),
  );

  byId("set-close").addEventListener("click", closeSettings);
  byId("set-add").addEventListener("click", () => void addProfile());
  page.querySelectorAll<HTMLElement>("[data-pid]").forEach((row) => {
    row.addEventListener("click", () => {
      editingProfileId = row.dataset.pid ?? null;
      pulledModels = [];
      pullStatus = null;
      refreshSettings();
    });
  });
  page.querySelectorAll<HTMLElement>("[data-activate]").forEach((b) =>
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      if (state.aiSettings) state.aiSettings.active_id = b.dataset.activate ?? null;
      void persistAi();
      refreshSettings();
    }),
  );
  page.querySelectorAll<HTMLElement>("[data-del]").forEach((b) =>
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      void deleteProfile(b.dataset.del ?? "");
    }),
  );
  document.getElementById("set-pull")?.addEventListener("click", () => void pullModels());
  document.getElementById("set-test")?.addEventListener("click", () => void testConn());
  document.getElementById("set-save")?.addEventListener("click", () => void saveProfile());
  const keyToggle = document.getElementById("set-key-toggle");
  keyToggle?.addEventListener("click", () => {
    const input = byId("set-key") as HTMLInputElement;
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    keyToggle.textContent = show ? "隐藏" : "显示";
  });
  const modelSelect = document.getElementById("set-model-select") as HTMLSelectElement | null;
  modelSelect?.addEventListener("change", () => {
    if (!modelSelect.value) return;
    (byId("set-model") as HTMLInputElement).value = modelSelect.value;
    captureSettingsEditor();
  });
}

async function persistAi(): Promise<void> {
  captureSettingsEditor();
  if (state.aiSettings) await api.saveAiSettings(state.aiSettings);
}

async function addProfile(): Promise<void> {
  if (!state.aiSettings) return;
  captureSettingsEditor();
  const id = crypto.randomUUID();
  state.aiSettings.profiles.push({
    id,
    name: "新配置",
    format: "openai",
    base_url: "https://api.openai.com/v1",
    model: "",
    api_key: "",
    embed_model: "",
    embed_base_url: "",
    embed_api_key: "",
  });
  if (!state.aiSettings.active_id) state.aiSettings.active_id = id;
  editingProfileId = id;
  pulledModels = [];
  pullStatus = null;
  await persistAi();
  renderSettingsPage();
}

async function deleteProfile(id: string): Promise<void> {
  if (!state.aiSettings) return;
  state.aiSettings.profiles = state.aiSettings.profiles.filter((p) => p.id !== id);
  if (state.aiSettings.active_id === id) {
    state.aiSettings.active_id = state.aiSettings.profiles[0]?.id ?? null;
  }
  if (editingProfileId === id) editingProfileId = state.aiSettings.active_id;
  await api.saveAiSettings(state.aiSettings);
  renderSettingsPage();
}

async function saveProfile(): Promise<void> {
  captureSettingsEditor();
  if (state.aiSettings) await api.saveAiSettings(state.aiSettings);
  pullStatus = "配置已保存";
  renderSettingsPage();
  toast("配置已保存");
}

async function testConn(): Promise<void> {
  captureSettingsEditor();
  const p = state.aiSettings?.profiles.find((x) => x.id === editingProfileId);
  if (!p) {
    toast("请先新增或选择一套配置");
    return;
  }
  if (!p.base_url || !p.api_key || !p.model) {
    pullStatus = "请先填写 Base URL、API Key 和 Model";
    renderSettingsPage();
    return;
  }
  await persistAi(); // save what we're testing
  const btn = document.getElementById("set-test") as HTMLButtonElement | null;
  if (btn) {
    btn.disabled = true;
    btn.textContent = "测试中…";
  }
  try {
    pullStatus = await api.aiTest(p.format, p.base_url, p.api_key, p.model);
  } catch (e) {
    pullStatus = `测试失败: ${String(e)}`;
    console.error("ai test failed:", e);
  }
  renderSettingsPage();
  toast(pullStatus);
}

async function pullModels(): Promise<void> {
  captureSettingsEditor();
  const p = state.aiSettings?.profiles.find((x) => x.id === editingProfileId);
  if (!p) {
    toast("请先新增或选择一套配置");
    return;
  }
  if (!p.base_url || !p.api_key) {
    pullStatus = "请先填写 Base URL 和 API Key";
    renderSettingsPage();
    return;
  }
  const btn = document.getElementById("set-pull") as HTMLButtonElement | null;
  if (btn) {
    btn.disabled = true;
    btn.textContent = "拉取中…";
  }
  try {
    pulledModels = await api.aiListModels(p.format, p.base_url, p.api_key);
    pullStatus = pulledModels.length
      ? `已拉取 ${pulledModels.length} 个模型,请在下方下拉选择`
      : "接口返回 0 个模型,可在 Model 框手填";
  } catch (e) {
    pulledModels = [];
    pullStatus = `拉取失败: ${String(e)}\n\n提示:部分接口不提供模型列表(常见 404),这不影响索引——直接在上方 Model 框手填模型名(如 deepseek-chat)再「保存此配置」即可。`;
    console.error("pull models failed:", e);
  }
  renderSettingsPage();
  toast(pullStatus);
}

// ---------------------------------------------------------------------------
// data loading
// ---------------------------------------------------------------------------

async function loadFolders(): Promise<void> {
  state.folders = await api.listFolders();
}

async function loadDocuments(): Promise<void> {
  // The middle Explorer shows the whole tree, so we always load every document
  // and group them by folder at render time.
  state.documents = await api.listAllDocuments();
}

async function selectDocument(docId: number): Promise<void> {
  state.selectedDocId = docId;
  state.viewingVersionId = null;
  state.versionContent = null;
  state.aiBarExpanded = false;
  const result = await api.openDocument(docId);
  state.open = result;
  try {
    state.openIndex = await api.getDocTags(docId);
  } catch {
    state.openIndex = null;
  }
  // surface the auto-version-save outcome
  if (result.refresh.status === "changed") {
    toast(`已自动保存新版本 · ${fmtTime(result.refresh.created_at)}`);
  } else if (result.refresh.status === "too_large") {
    toast("文件超过 100MB,已放弃版本追踪");
  }
  // refresh the row metadata (version_count may have changed)
  await loadDocuments();
  renderDocList();
  renderViewer();
}

async function viewVersion(versionId: number | null): Promise<void> {
  state.viewingVersionId = versionId;
  if (versionId === null) {
    state.versionContent = null;
  } else {
    state.versionContent = await api.getVersionContent(versionId);
  }
  renderViewer();
}

// ---------------------------------------------------------------------------
// actions
// ---------------------------------------------------------------------------

async function importViaDialog(): Promise<void> {
  try {
    const selected = await openDialog({
      multiple: true,
      filters: [
        { name: "Markdown", extensions: ["md", "markdown", "mdown", "mkd", "txt"] },
      ],
    });
    if (!selected) return;
    const paths = Array.isArray(selected) ? selected : [selected];
    await doImport(paths);
  } catch (e) {
    toast(`导入失败: ${String(e)}`);
  }
}

// Handles a mix of files and folders (drag-drop or dialog). Directories are
// scanned recursively; empty folders are pruned by the backend.
async function doImport(paths: string[]): Promise<void> {
  try {
    const sum = await api.importMixed(paths, null); // always land in 未整理
    await loadFolders();
    await loadDocuments();
    renderDocList();
    if (sum.documents_imported > 0) {
      const folders = sum.folders_created
        ? ` / 新建 ${sum.folders_created} 个文件夹`
        : "";
      toast(`已导入 ${sum.documents_imported} 个文档${folders}`);
    } else {
      toast("没有可导入的 Markdown 文档");
    }
    // optional: auto-index newly imported (still-unindexed) documents
    if (sum.documents_imported > 0 && state.aiSettings?.auto_analyze && hasActiveProfile()) {
      const all = await api.listAllDocuments();
      const todo = all.filter((d) => !d.indexed_at).map((d) => d.id);
      if (todo.length) await analyzeBatch(todo);
    }
  } catch (e) {
    toast(`导入失败: ${String(e)}`);
  }
}

async function importDirViaDialog(): Promise<void> {
  try {
    const dir = await openDialog({ directory: true, multiple: false });
    if (!dir || Array.isArray(dir)) return;
    const sum = await api.importDirectory(dir, null); // always land in 未整理
    await loadFolders();
    await loadDocuments();
    renderDocList();
    if (sum.documents_imported > 0) {
      toast(`导入目录: ${sum.documents_imported} 个文档 / 新建 ${sum.folders_created} 个文件夹`);
    } else {
      toast("该目录下没有找到 Markdown 文档");
    }
  } catch (e) {
    toast(`导入目录失败: ${String(e)}`);
  }
}

async function newFolder(parentId: number | null, organized: boolean): Promise<void> {
  const name = await promptModal("新建文件夹名称", "未命名文件夹");
  if (!name) return;
  await api.createFolder(name, parentId, organized);
  await loadFolders();
  renderDocList();
}

/** Move a folder between the 未整理 inbox and the 整理 area. */
async function toggleFolderOrganized(folder: Folder): Promise<void> {
  await api.setFolderOrganized(folder.id, !folder.organized);
  await loadFolders();
  renderDocList();
  toast(folder.organized ? "已移回未整理" : "已移入整理");
}

async function renameFolderAction(folder: Folder): Promise<void> {
  const name = await promptModal("重命名文件夹", folder.name);
  if (!name) return;
  await api.renameFolder(folder.id, name);
  await loadFolders();
  renderDocList();
}

async function deleteFolderAction(folder: Folder): Promise<void> {
  const ok = await confirmModal(`删除文件夹「${folder.name}」?\n内含文档会移到「未分类」,不会被删除。`);
  if (!ok) return;
  await api.deleteFolder(folder.id);
  await loadFolders();
  await loadDocuments();
  renderDocList();
}

async function moveDoc(docId: number, folderId: number | null): Promise<void> {
  await api.moveDocument(docId, folderId);
  await loadDocuments();
  renderDocList();
  toast("已移动");
}

async function renameDoc(doc: Document): Promise<void> {
  const title = await promptModal("重命名文档", doc.title);
  if (!title) return;
  await api.renameDocument(doc.id, title);
  await loadDocuments();
  renderDocList();
  if (state.open && state.open.document.id === doc.id) {
    state.open.document.title = title;
    renderViewer();
  }
}

async function deleteDoc(doc: Document): Promise<void> {
  const ok = await confirmModal(`从库中移除「${doc.title}」?\n磁盘上的原文件不会被删除。`);
  if (!ok) return;
  await api.deleteDocument(doc.id);
  if (state.selectedDocId === doc.id) {
    state.selectedDocId = null;
    state.open = null;
  }
  await loadDocuments();
  renderDocList();
  renderViewer();
}

async function exportVersionAction(versionId: number, suggestedName: string): Promise<void> {
  const dest = await saveDialog({
    defaultPath: suggestedName,
    filters: [{ name: "Markdown", extensions: ["md"] }],
  });
  if (!dest) return;
  await api.exportVersion(versionId, dest);
  toast("已导出");
}

async function manualRefresh(): Promise<void> {
  if (state.selectedDocId === null) return;
  const status = await api.refreshDocument(state.selectedDocId);
  if (status.status === "changed") toast(`检测到变更,已存新版本 · ${fmtTime(status.created_at)}`);
  else if (status.status === "unchanged") toast("内容无变化");
  else if (status.status === "too_large") toast("文件超过 100MB,已放弃追踪");
  else if (status.status === "missing") toast("源文件已丢失");
  await selectDocument(state.selectedDocId);
}

async function previewTooLarge(docId: number): Promise<void> {
  const content = await api.readRaw(docId, 2 * 1024 * 1024);
  state.versionContent = content;
  state.viewingVersionId = -1; // sentinel: capped preview
  renderViewer();
}

// ---------------------------------------------------------------------------
// AI indexing (tags + summary), with progress + live token metering
// ---------------------------------------------------------------------------

let aiBusy = false;

function hasActiveProfile(): boolean {
  const ai = state.aiSettings;
  if (!ai || !ai.profiles.length) return false;
  const p = ai.profiles.find((x) => x.id === ai.active_id) ?? ai.profiles[0];
  return !!(p && p.base_url && p.api_key && p.model);
}

async function refreshOpenIndex(): Promise<void> {
  if (state.selectedDocId === null || !state.open) return;
  try {
    state.open.document = await api.getDocument(state.selectedDocId);
    state.openIndex = await api.getDocTags(state.selectedDocId);
    renderViewer();
  } catch {
    /* ignore */
  }
}

async function analyzeBatch(docIds: number[]): Promise<void> {
  if (aiBusy) {
    toast("正在分析中,请稍候");
    return;
  }
  if (!docIds.length) {
    toast("没有要分析的文档");
    return;
  }
  if (!hasActiveProfile()) {
    toast("请先在设置里配置并激活一套 AI");
    openSettings();
    return;
  }

  aiBusy = true;
  const prog = byId("ai-progress");
  prog.classList.remove("hidden");
  let tokens = 0;
  let done = 0;
  let failed = 0;
  const total = docIds.length;
  const draw = () => {
    prog.innerHTML = `
      <div class="ai-prog-bar"><div class="ai-prog-fill" style="width:${(done / total) * 100}%"></div></div>
      <div class="ai-prog-text">AI 索引 ${done}/${total} · 已用 ${fmtTokens(tokens)} token${failed ? ` · ${failed} 失败` : ""}</div>`;
  };
  draw();

  let firstErr = "";
  const conc = Math.max(1, Math.floor(state.aiSettings?.concurrency ?? 3));
  let next = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const i = next++;
      if (i >= docIds.length) break;
      try {
        const r = await api.analyzeDocument(docIds[i]);
        tokens += r.tokens;
      } catch (e) {
        failed += 1;
        if (!firstErr) firstErr = String(e);
        console.error("analyze failed:", e);
      }
      done += 1;
      draw();
    }
  };
  // run up to `conc` documents in parallel
  await Promise.all(
    Array.from({ length: Math.min(conc, docIds.length) }, () => worker()),
  );

  prog.classList.add("hidden");
  aiBusy = false;
  await loadDocuments();
  renderDocList();
  await refreshOpenIndex();
  if (firstErr) {
    toast(`分析失败(${failed}/${total}): ${firstErr}`);
  } else {
    toast(`索引完成 ${done}/${total} · 共 ${fmtTokens(tokens)} token`);
  }
}

async function analyzeFolder(folderId: number): Promise<void> {
  // recursive: this folder + all descendant subfolders; skip already-indexed
  const docs = await api.listDocumentsRecursive(folderId);
  const todo = docs.filter((d) => !d.indexed_at).map((d) => d.id);
  if (!todo.length) {
    toast(docs.length ? "该文件夹下都已索引,已跳过" : "该文件夹下没有文档");
    return;
  }
  await analyzeBatch(todo);
}

// ---------------------------------------------------------------------------
// vector index build (embed deduped keywords + summaries, batched + parallel)
// ---------------------------------------------------------------------------

function activeEmbedProfile() {
  const ai = state.aiSettings;
  if (!ai) return null;
  const p = ai.profiles.find((x) => x.id === ai.active_id) ?? ai.profiles[0];
  return p && p.embed_model.trim() ? p : null;
}

/** Embed a list of (already-deduped) term texts, batched + parallel. */
async function embedTexts(pending: string[], label: string): Promise<void> {
  const ai = state.aiSettings;
  if (!ai || aiBusy) {
    if (aiBusy) toast("正在处理中,请稍候");
    return;
  }
  aiBusy = true;
  const prog = byId("ai-progress");
  prog.classList.remove("hidden");
  const batchSize = Math.max(1, ai.embed_batch || 128);
  const conc = Math.max(1, ai.embed_concurrency || 8);
  const batches: string[][] = [];
  for (let i = 0; i < pending.length; i += batchSize) batches.push(pending.slice(i, i + batchSize));

  let tokens = 0;
  let doneItems = 0;
  let failed = 0;
  let firstErr = "";
  const total = pending.length;
  const draw = () => {
    prog.innerHTML = `
      <div class="ai-prog-bar"><div class="ai-prog-fill" style="width:${(doneItems / total) * 100}%"></div></div>
      <div class="ai-prog-text">${label} ${doneItems}/${total} 词条 · 已用 ${fmtTokens(tokens)} token${failed ? ` · ${failed} 失败` : ""}</div>`;
  };
  draw();

  let next = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const i = next++;
      if (i >= batches.length) break;
      const b = batches[i];
      try {
        tokens += await api.embedTerms(b);
      } catch (e) {
        failed += b.length;
        if (!firstErr) firstErr = String(e);
        console.error("embed batch failed:", e);
      }
      doneItems += b.length;
      draw();
    }
  };
  await Promise.all(Array.from({ length: Math.min(conc, batches.length) }, () => worker()));

  prog.classList.add("hidden");
  aiBusy = false;
  try {
    state.embeddedTags = new Set(await api.listEmbeddedTags());
  } catch {
    /* ignore */
  }
  if (state.open) renderViewer();
  if (firstErr) toast(`${label}失败: ${firstErr}`);
  else toast(`${label}完成 · ${total} 词条 · 共 ${fmtTokens(tokens)} token`);
}

async function buildEmbeddings(): Promise<void> {
  if (aiBusy) {
    toast("正在处理中,请稍候");
    return;
  }
  if (!activeEmbedProfile()) {
    toast("请先在设置里填 Embedding 模型并保存");
    return;
  }
  await persistAi();
  let pending: string[];
  try {
    await api.syncTerms();
    pending = await api.pendingTerms();
  } catch (e) {
    toast(`准备失败: ${String(e)}`);
    return;
  }
  if (!pending.length) {
    toast("没有需要嵌入的关键词/摘要(都已嵌入)");
    return;
  }
  await embedTexts(pending, "向量索引");
}

async function embedFolder(folderId: number): Promise<void> {
  if (aiBusy) {
    toast("正在处理中,请稍候");
    return;
  }
  if (!activeEmbedProfile()) {
    toast("请先在设置里填 Embedding 模型并保存");
    return;
  }
  await persistAi();
  let pending: string[];
  try {
    pending = await api.pendingTermsForFolder(folderId);
  } catch (e) {
    toast(`准备失败: ${String(e)}`);
    return;
  }
  if (!pending.length) {
    toast("该文件夹没有可嵌入的词条(需先完成 AI 索引,或都已嵌入)");
    return;
  }
  await embedTexts(pending, "向量计算");
}

// ---------------------------------------------------------------------------
// knowledge graph view (force-graph, Layer 0)
// ---------------------------------------------------------------------------

// The graph is explored, not dumped: search a node, pick it as the focus, then
// draw only its 1/2/3-hop neighborhood (BFS over the full graph, client-side).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let graphFg: any = null;
let fullGraph: Graph | null = null;
const graphAdj = new Map<string, string[]>();
let graphFocus: string | null = null;
let graphDepth = 1;
let graphGlobalStats = "";
let graphSearchTimer: number | undefined;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let graphHoverNode: any = null;
// node click vs double-click discrimination (single = refocus, double = preview)
let gClickId: string | null = null;
let gClickTime = 0;
let gClickTimer: number | undefined;
// dockable preview drawer
let graphPreviewSide: "left" | "right" =
  localStorage.getItem("td-graph-preview-side") === "left" ? "left" : "right";
let graphPreviewDoc: number | null = null;

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

const graphNodeLabel = (n: GraphNode): string => (n.kind === "doc" ? n.label : "#" + n.label);

function buildGraphAdj(g: Graph): void {
  graphAdj.clear();
  const add = (a: string, b: string) => {
    const l = graphAdj.get(a);
    if (l) l.push(b);
    else graphAdj.set(a, [b]);
  };
  for (const e of g.edges) {
    add(e.source, e.target);
    add(e.target, e.source);
  }
}

/** BFS hop-distance from a root node, capped at `depth`. */
function hopDistances(rootId: string, depth: number): Map<string, number> {
  const dist = new Map<string, number>([[rootId, 0]]);
  let frontier = [rootId];
  for (let d = 1; d <= depth; d++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const nb of graphAdj.get(id) ?? []) {
        if (!dist.has(nb)) {
          dist.set(nb, d);
          next.push(nb);
        }
      }
    }
    frontier = next;
    if (!frontier.length) break;
  }
  return dist;
}

function destroyGraphFg(): void {
  if (graphFg && typeof graphFg._destructor === "function") graphFg._destructor();
  graphFg = null;
}

function showGraphMessage(msg: string): void {
  destroyGraphFg();
  byId("graph-canvas").innerHTML = `<div class="graph-empty">${esc(msg)}</div>`;
}

const GRAPH_HINT = "在上方搜索一个文档或标签,选中后选择「一 / 二 / 三级关联」绘制其子图。";

async function openGraph(): Promise<void> {
  const view = byId("graph-view");
  view.classList.remove("hidden");
  closeGraphPreview();
  byId("graph-stats").textContent = "加载中…";
  try {
    fullGraph = await api.getGraph();
  } catch (e) {
    toast(`图谱加载失败: ${String(e)}`);
    view.classList.add("hidden");
    return;
  }
  buildGraphAdj(fullGraph);
  graphFocus = null;
  graphDepth = 1;
  (byId("graph-search") as HTMLInputElement).value = "";
  byId("graph-results").classList.add("hidden");
  byId("graph-results").innerHTML = "";
  renderGraphDepth();
  renderGraphFocusLabel();

  const docCount = fullGraph.nodes.filter((n) => n.kind === "doc").length;
  const tagCount = fullGraph.nodes.filter((n) => n.kind === "tag").length;
  if (!fullGraph.nodes.length) {
    graphGlobalStats = "";
    byId("graph-stats").textContent = "";
    showGraphMessage(
      "还没有可成图的节点。先给文档做 AI 分析(打标签),或在文档里用 [[标题]] / 相对链接互相引用。",
    );
    return;
  }
  graphGlobalStats = `${docCount} 文档 · ${tagCount} 标签 · ${fullGraph.edges.length} 关系`;
  byId("graph-stats").textContent = graphGlobalStats;
  showGraphMessage(GRAPH_HINT);
}

function renderGraphDepth(): void {
  const el = byId("graph-depth");
  const labels: Record<number, string> = { 1: "一级", 2: "二级", 3: "三级" };
  el.innerHTML = [1, 2, 3]
    .map(
      (d) =>
        `<button class="gdepth-btn${graphDepth === d ? " active" : ""}" data-d="${d}">${labels[d]}</button>`,
    )
    .join("");
  el.querySelectorAll<HTMLElement>("[data-d]").forEach((b) =>
    b.addEventListener("click", () => {
      graphDepth = Number(b.dataset.d);
      renderGraphDepth();
      if (graphFocus) drawFocusGraph();
    }),
  );
}

function renderGraphFocusLabel(): void {
  const el = byId("graph-focus");
  if (!graphFocus || !fullGraph) {
    el.innerHTML = "";
    return;
  }
  const n = fullGraph.nodes.find((x) => x.id === graphFocus);
  if (!n) {
    el.innerHTML = "";
    return;
  }
  const docId = n.doc_id;
  const openBtn =
    n.kind === "doc" && docId != null ? ` <button id="graph-open-doc" class="link-btn">打开</button>` : "";
  el.innerHTML = `焦点:${esc(graphNodeLabel(n))}${openBtn} <button id="graph-clear" class="link-btn">清除</button>`;
  document.getElementById("graph-open-doc")?.addEventListener("click", () => {
    closeGraph();
    if (docId != null) void selectDocument(docId);
  });
  document.getElementById("graph-clear")?.addEventListener("click", clearGraphFocus);
}

function clearGraphFocus(): void {
  graphFocus = null;
  (byId("graph-search") as HTMLInputElement).value = "";
  byId("graph-results").classList.add("hidden");
  renderGraphFocusLabel();
  byId("graph-stats").textContent = graphGlobalStats;
  showGraphMessage(GRAPH_HINT);
}

function runGraphSearch(q: string): void {
  const results = byId("graph-results");
  const query = q.trim().toLowerCase();
  if (!query || !fullGraph) {
    results.classList.add("hidden");
    results.innerHTML = "";
    return;
  }
  const matches = fullGraph.nodes
    .filter((n) => {
      const hay = (n.kind === "doc" ? `${n.label} ${n.summary ?? ""}` : n.label).toLowerCase();
      return hay.includes(query);
    })
    .sort((a, b) => (graphAdj.get(b.id)?.length ?? 0) - (graphAdj.get(a.id)?.length ?? 0))
    .slice(0, 40);
  if (!matches.length) {
    results.innerHTML = '<div class="graph-result-empty">无匹配</div>';
    results.classList.remove("hidden");
    return;
  }
  results.innerHTML = matches
    .map(
      (n) =>
        `<div class="graph-result" data-id="${esc(n.id)}">
           <span class="gr-kind ${n.kind}">${n.kind === "doc" ? "文档" : "标签"}</span>
           <span class="gr-label">${esc(graphNodeLabel(n))}</span>
           <span class="gr-deg" title="关联数">${graphAdj.get(n.id)?.length ?? 0}</span>
         </div>`,
    )
    .join("");
  results.classList.remove("hidden");
  results.querySelectorAll<HTMLElement>("[data-id]").forEach((el) =>
    el.addEventListener("click", () => setGraphFocus(el.dataset.id ?? "")),
  );
}

function setGraphFocus(id: string): void {
  if (!id || !fullGraph) return;
  graphFocus = id;
  const n = fullGraph.nodes.find((x) => x.id === id);
  (byId("graph-search") as HTMLInputElement).value = n ? graphNodeLabel(n) : "";
  byId("graph-results").classList.add("hidden");
  renderGraphFocusLabel();
  drawFocusGraph();
}

function drawFocusGraph(): void {
  if (!fullGraph || !graphFocus) return;
  const dist = hopDistances(graphFocus, graphDepth);
  const ids = new Set(dist.keys());
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const nodes = fullGraph.nodes
    .filter((n) => ids.has(n.id))
    .map((n) => ({ ...n, hop: dist.get(n.id) ?? 99 }) as any);
  const links = fullGraph.edges
    .filter((e) => ids.has(e.source) && ids.has(e.target))
    .map((e) => ({ source: e.source, target: e.target, kind: e.kind }));
  byId("graph-stats").textContent = `${graphDepth} 级关联 · ${nodes.length} 节点 / ${links.length} 关系`;
  void initForceGraph(nodes, links);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function graphContextMenu(n: any | null): MenuItem[] {
  if (n) {
    const items: MenuItem[] = [];
    if (n.kind === "doc" && n.doc_id != null) {
      items.push({ label: "预览", onClick: () => void openGraphPreview(n.doc_id, n.label) });
      items.push({
        label: "打开文档",
        onClick: () => {
          closeGraph();
          void selectDocument(n.doc_id);
        },
      });
    }
    items.push({ label: "以此为焦点", onClick: () => setGraphFocus(n.id) });
    return items;
  }
  // right-click on empty canvas
  return [
    { label: "适应窗口", onClick: () => graphFg?.zoomToFit(400, 70) },
    graphFocus
      ? { label: "清除焦点", onClick: () => clearGraphFocus() }
      : { label: "搜索节点…", onClick: () => (byId("graph-search") as HTMLInputElement).focus() },
    { label: "关闭图谱", onClick: () => closeGraph() },
  ];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function initForceGraph(nodes: any[], links: any[]): Promise<void> {
  const el = byId("graph-canvas");
  el.innerHTML = "";
  const text = cssVar("--text") || "#111";
  const dim = cssVar("--text-faint") || "#999";
  const bg = cssVar("--bg") || "#fff";
  const faint = cssVar("--border-strong") || "#ccc";

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ForceGraph: any = (await import("force-graph")).default;
  destroyGraphFg();
  graphFg = ForceGraph()(el);
  graphFg
    .backgroundColor(bg)
    .graphData({ nodes, links })
    .nodeId("id")
    .nodeRelSize(4)
    .autoPauseRedraw(false)
    .nodeLabel((n: any) => (n.kind === "doc" ? n.summary || n.label : "#" + n.label))
    .linkColor((l: any) => (l.kind === "link" ? text : faint))
    .linkWidth((l: any) => (l.kind === "link" ? 1.4 : 0.4))
    .linkDirectionalArrowLength((l: any) => (l.kind === "link" ? 3 : 0))
    .linkDirectionalArrowRelPos(1)
    .nodeCanvasObject((n: any, ctx: CanvasRenderingContext2D, scale: number) => {
      const isDoc = n.kind === "doc";
      const isFocus = n.id === graphFocus;
      ctx.globalAlpha = Math.max(0.32, 1 - (n.hop ?? 0) * 0.26);

      // Document = filled SQUARE; Keyword = hollow CIRCLE. Shape, not just
      // fill, so the two kinds are unmistakable in black & white.
      let extent: number; // half-size / radius, used to offset the label
      if (isDoc) {
        const s = isFocus ? 5.5 : 3.6;
        extent = s;
        ctx.fillStyle = text;
        ctx.fillRect(n.x - s, n.y - s, s * 2, s * 2);
        if (isFocus) {
          ctx.lineWidth = 1.8 / scale;
          ctx.strokeStyle = text;
          const o = s + 2.5 / scale;
          ctx.strokeRect(n.x - o, n.y - o, o * 2, o * 2);
        }
      } else {
        const r = isFocus ? 5 : 3;
        extent = r;
        ctx.beginPath();
        ctx.arc(n.x, n.y, r, 0, 2 * Math.PI);
        ctx.fillStyle = bg;
        ctx.fill();
        ctx.lineWidth = (isFocus ? 1.8 : 1.3) / scale;
        ctx.strokeStyle = isFocus ? text : dim;
        ctx.stroke();
        if (isFocus) {
          ctx.beginPath();
          ctx.arc(n.x, n.y, r + 2.5 / scale, 0, 2 * Math.PI);
          ctx.lineWidth = 1 / scale;
          ctx.stroke();
        }
      }

      if (isFocus || (n.hop ?? 0) <= 1 || scale > 1.1) {
        const raw = isDoc ? n.label : "#" + n.label;
        const label = raw.length > 24 ? raw.slice(0, 24) + "…" : raw;
        ctx.font = `${(isFocus ? 12.5 : 11) / scale}px ${isDoc ? "sans-serif" : "monospace"}`;
        ctx.fillStyle = isDoc ? text : dim;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(label, n.x + extent + 3 / scale, n.y);
      }
      ctx.globalAlpha = 1;
    })
    .nodePointerAreaPaint((n: any, color: string, ctx: CanvasRenderingContext2D) => {
      ctx.fillStyle = color;
      if (n.kind === "doc") {
        const s = 5;
        ctx.fillRect(n.x - s, n.y - s, s * 2, s * 2);
      } else {
        ctx.beginPath();
        ctx.arc(n.x, n.y, 4.5, 0, 2 * Math.PI);
        ctx.fill();
      }
    })
    .onNodeClick((n: any) => {
      // single click = re-center exploration; double click a doc = preview drawer
      const now = Date.now();
      if (n.id === gClickId && now - gClickTime < 300) {
        if (gClickTimer) window.clearTimeout(gClickTimer);
        gClickId = null;
        if (n.kind === "doc" && n.doc_id != null) void openGraphPreview(n.doc_id, n.label);
        return;
      }
      gClickId = n.id;
      gClickTime = now;
      if (gClickTimer) window.clearTimeout(gClickTimer);
      gClickTimer = window.setTimeout(() => {
        setGraphFocus(n.id);
        gClickId = null;
      }, 240);
    })
    // track the hovered node so a right-click (handled on the canvas below) knows
    // whether it landed on a node or empty space.
    .onNodeHover((n: any) => {
      graphHoverNode = n || null;
    })
    .width(el.clientWidth)
    .height(el.clientHeight);

  graphFg.d3Force("charge").strength(-110);
  setTimeout(() => {
    if (graphFg) graphFg.zoomToFit(450, 70);
  }, 450);
}

function applyGraphPreviewSide(): void {
  const p = byId("graph-preview");
  p.classList.toggle("left", graphPreviewSide === "left");
  p.classList.toggle("right", graphPreviewSide === "right");
  byId("gp-dock-left").classList.toggle("active", graphPreviewSide === "left");
  byId("gp-dock-right").classList.toggle("active", graphPreviewSide === "right");
}

function setGraphPreviewSide(side: "left" | "right"): void {
  graphPreviewSide = side;
  localStorage.setItem("td-graph-preview-side", side);
  applyGraphPreviewSide();
}

/** Double-click a document node -> slide-out preview docked left/right. */
async function openGraphPreview(docId: number, title: string): Promise<void> {
  graphPreviewDoc = docId;
  byId("gp-title").textContent = title;
  const body = byId("gp-body");
  body.innerHTML = '<p class="empty-hint">加载中…</p>';
  byId("graph-preview").classList.remove("hidden");
  applyGraphPreviewSide();
  try {
    const content = await api.readRaw(docId, 2 * 1024 * 1024); // read-only, no version side effects
    body.innerHTML = renderMarkdown(content);
    void enhanceMermaid(body, isDark());
  } catch (e) {
    body.innerHTML = `<p class="empty-hint">加载失败: ${esc(String(e))}</p>`;
  }
}

function closeGraphPreview(): void {
  byId("graph-preview").classList.add("hidden");
  graphPreviewDoc = null;
}

function closeGraph(): void {
  byId("graph-view").classList.add("hidden");
  closeGraphPreview();
  destroyGraphFg();
  byId("graph-canvas").innerHTML = "";
  graphHoverNode = null;
}

// ---------------------------------------------------------------------------
// global hybrid search
// ---------------------------------------------------------------------------

let searchTimer: number | undefined;

function openSearch(): void {
  byId("search-overlay").classList.remove("hidden");
  const input = byId("search-input") as HTMLInputElement;
  input.value = "";
  byId("search-results").innerHTML = "";
  setTimeout(() => input.focus(), 0);
}

function closeSearch(): void {
  byId("search-overlay").classList.add("hidden");
}

async function runSearch(q: string): Promise<void> {
  const results = byId("search-results");
  const query = q.trim();
  if (!query) {
    results.innerHTML = "";
    return;
  }
  let hits;
  try {
    hits = await api.search(query, 30);
  } catch (e) {
    results.innerHTML = `<div class="search-empty">搜索失败: ${esc(String(e))}</div>`;
    return;
  }
  if (!hits.length) {
    results.innerHTML = '<div class="search-empty">无结果</div>';
    return;
  }
  const srcLabel = (s: string) =>
    s === "both" ? "关键词+向量" : s === "vector" ? "向量" : "关键词";
  results.innerHTML = hits
    .map(
      (h) => `
      <div class="search-hit" data-doc="${h.doc_id}">
        <div class="search-hit-head">
          <span class="search-hit-title">${esc(h.title)}</span>
          <span class="hit-src ${h.source}">${srcLabel(h.source)}</span>
        </div>
        ${h.snippet ? `<div class="search-hit-snippet">${esc(h.snippet)}</div>` : ""}
        ${
          h.matched.length
            ? `<div class="search-hit-kw">${h.matched.map((k) => `<span class="hit-kw">${esc(k)}</span>`).join("")}</div>`
            : ""
        }
      </div>`,
    )
    .join("");
  results.querySelectorAll<HTMLElement>("[data-doc]").forEach((el) => {
    el.addEventListener("click", () => {
      closeSearch();
      void selectDocument(Number(el.dataset.doc));
    });
  });
}

// ---------------------------------------------------------------------------
// AI organize (plan -> Copilot chat refine -> apply)
// ---------------------------------------------------------------------------

let organizeName = "";
let organizePlanState: OrganizePlan | null = null;
let organizeHistory: ChatMessage[] = [];
const organizeDocTitles = new Map<number, string>();

function openOrganize(): void {
  if (!hasActiveProfile()) {
    toast("请先在设置里配置并激活一套 AI");
    openSettings();
    return;
  }
  const ov = document.createElement("div");
  ov.className = "modal-overlay";
  ov.innerHTML = `
    <div class="modal">
      <div class="modal-title">AI 整理(未整理 + 已索引)</div>
      <input id="org-name" class="modal-input" type="text" placeholder="给本次整理/顶层文件夹起名(如:知识库)" />
      <textarea id="org-req" class="modal-textarea" placeholder="整理要求(自然语言):如 按主题分组,技术与笔记分开,草稿单独放…"></textarea>
      <div class="modal-actions">
        <button class="btn ghost" data-act="cancel">取消</button>
        <button class="btn primary" data-act="ok">生成方案</button>
      </div>
    </div>`;
  document.body.appendChild(ov);
  const nameEl = ov.querySelector<HTMLInputElement>("#org-name")!;
  const reqEl = ov.querySelector<HTMLTextAreaElement>("#org-req")!;
  setTimeout(() => nameEl.focus(), 0);
  const close = () => ov.remove();
  ov.querySelector<HTMLElement>('[data-act="cancel"]')!.addEventListener("click", close);
  ov.addEventListener("mousedown", (e) => {
    if (e.target === ov) close();
  });
  ov.querySelector<HTMLElement>('[data-act="ok"]')!.addEventListener("click", () => {
    const name = nameEl.value.trim() || "整理";
    const req = reqEl.value.trim();
    if (!req) {
      toast("请填写整理要求");
      return;
    }
    close();
    void generateOrganize(name, req);
  });
}

async function generateOrganize(name: string, requirements: string): Promise<void> {
  toast("AI 正在生成整理方案…");
  let res;
  try {
    res = await api.organizePlan(requirements);
  } catch (e) {
    toast(`生成失败: ${String(e)}`);
    return;
  }
  organizeName = name;
  organizePlanState = res.plan;
  organizeHistory = [];
  organizeDocTitles.clear();
  try {
    (await api.listAllDocuments()).forEach((d) => organizeDocTitles.set(d.id, d.title));
  } catch {
    /* ignore */
  }
  byId("organize-view").classList.remove("hidden");
  byId("organize-name").textContent = `AI 整理:${name}`;
  byId("organize-stats").textContent = `${res.doc_count} 篇 · ${fmtTokens(res.tokens)} token`;
  renderPlan();
  renderChatMessages();
}

function renderPlan(): void {
  const el = byId("organize-plan");
  const plan = organizePlanState;
  if (!plan || !plan.folders.length) {
    el.innerHTML = '<div class="empty-hint">方案为空</div>';
    return;
  }
  const childrenOf = (pid: string | null) =>
    plan.folders.filter((f) => (f.parent ?? null) === pid);
  const renderNode = (f: PlanFolder, depth: number): string => {
    const docs = f.doc_ids
      .map((id) => `<div class="plan-doc">${esc(organizeDocTitles.get(id) ?? "#" + id)}</div>`)
      .join("");
    const kids = childrenOf(f.id)
      .map((c) => renderNode(c, depth + 1))
      .join("");
    return `
      <div class="plan-folder" style="margin-left:${depth * 18}px">
        <div class="plan-folder-name">${esc(f.name)} <span class="plan-count">${f.doc_ids.length}</span></div>
        ${f.description ? `<div class="plan-folder-desc">${esc(f.description)}</div>` : ""}
        <div class="plan-docs">${docs}</div>
      </div>${kids}`;
  };
  el.innerHTML = childrenOf(null)
    .map((f) => renderNode(f, 0))
    .join("");
}

function renderChatMessages(): void {
  const el = byId("chat-messages");
  el.innerHTML = organizeHistory
    .map((m) => `<div class="chat-msg ${m.role}">${esc(m.content)}</div>`)
    .join("");
  el.scrollTop = el.scrollHeight;
}

async function sendChat(): Promise<void> {
  const input = byId("chat-input") as HTMLInputElement;
  const msg = input.value.trim();
  if (!msg || !organizePlanState) return;
  input.value = "";
  organizeHistory.push({ role: "user", content: msg });
  renderChatMessages();
  const send = byId("chat-send") as HTMLButtonElement;
  send.disabled = true;
  try {
    const res = await api.organizeChat(organizePlanState, organizeHistory.slice(0, -1), msg);
    organizePlanState = res.plan;
    organizeHistory.push({ role: "assistant", content: res.reply || "(已更新方案)" });
    renderPlan();
    renderChatMessages();
  } catch (e) {
    organizeHistory.push({ role: "assistant", content: `出错: ${String(e)}` });
    renderChatMessages();
  } finally {
    send.disabled = false;
  }
}

async function doApplyOrganize(): Promise<void> {
  if (!organizePlanState) return;
  const ok = await confirmModal(
    `应用方案?将在「整理」区新建「${organizeName}」并按方案移动文档(不删除磁盘原文件)。`,
  );
  if (!ok) return;
  try {
    await api.applyOrganize(organizeName, organizePlanState);
  } catch (e) {
    toast(`应用失败: ${String(e)}`);
    return;
  }
  closeOrganize();
  await loadFolders();
  await loadDocuments();
  renderDocList();
  toast("已应用整理方案");
}

function closeOrganize(): void {
  byId("organize-view").classList.add("hidden");
}

// ---------------------------------------------------------------------------
// fullscreen immersive preview (Cmd+V / Ctrl+V, Esc to exit)
// ---------------------------------------------------------------------------

/** HTML for whatever the viewer is currently showing (current or a version). */
function currentBodyHtml(): string {
  const open = state.open;
  if (!open) return "";
  if (state.viewingVersionId !== null && state.versionContent !== null) {
    return renderMarkdown(state.versionContent);
  }
  if (open.refresh.status === "missing" || open.refresh.status === "too_large") {
    return "";
  }
  return renderMarkdown(open.content ?? "");
}

async function enterFullscreen(): Promise<void> {
  if (!state.open) return;
  const html = currentBodyHtml();
  const fs = byId("fs-preview");
  fs.innerHTML = `
    <button class="fs-hint" id="fs-exit">Esc 退出</button>
    <article class="markdown-body">${
      html || '<p class="empty-hint">当前文档无可预览内容</p>'
    }</article>`;
  fs.classList.remove("hidden");
  state.fullscreen = true;
  byId("fs-exit").addEventListener("click", () => void exitFullscreen());
  const article = fs.querySelector<HTMLElement>(".markdown-body");
  if (article) void enhanceMermaid(article, isDark());
  try {
    await getCurrentWindow().setFullscreen(true);
  } catch {
    // native fullscreen may be unavailable; the overlay still covers the window
  }
}

async function exitFullscreen(): Promise<void> {
  byId("fs-preview").classList.add("hidden");
  state.fullscreen = false;
  try {
    await getCurrentWindow().setFullscreen(false);
  } catch {
    // ignore
  }
}

async function toggleFullscreen(): Promise<void> {
  if (state.fullscreen) await exitFullscreen();
  else await enterFullscreen();
}

// ---------------------------------------------------------------------------
// rendering — sidebar (folder tree)
// ---------------------------------------------------------------------------

function folderChildren(parentId: number | null, organized: boolean): Folder[] {
  return state.folders.filter(
    (f) => f.parent_id === parentId && f.organized === organized,
  );
}

/** Documents that live directly in a folder (null = uncategorized inbox root). */
function docsInFolder(folderId: number | null): Document[] {
  return state.documents.filter((d) => d.folder_id === folderId);
}

/** A folder node in the Explorer tree: folders first, then its documents. */
function renderTreeFolder(f: Folder, depth: number, organized: boolean): string {
  const pad = 8 + depth * 14;
  const subFolders = folderChildren(f.id, organized);
  const subDocs = docsInFolder(f.id);
  const hasKids = subFolders.length + subDocs.length > 0;
  const expanded = state.expandedFolders.has(f.id);
  const chev = hasKids
    ? `<span class="chev${expanded ? " open" : ""}">${icChevron}</span>`
    : `<span class="chev-spacer"></span>`;
  const kids = expanded
    ? subFolders.map((c) => renderTreeFolder(c, depth + 1, organized)).join("") +
      subDocs.map((d) => renderTreeDoc(d, depth + 1)).join("")
    : "";
  return `
    <div class="nav-item tree-folder" data-folder="${f.id}" style="padding-left:${pad}px">
      ${chev}<span class="nav-icon">${icFolder}</span><span class="nav-label">${esc(f.name)}</span>
    </div>${kids}`;
}

/** A document (file) leaf in the Explorer tree. */
function renderTreeDoc(d: Document, depth: number): string {
  const active = d.id === state.selectedDocId ? " active" : "";
  const pad = 8 + depth * 14 + 14; // align past the chevron column
  let badge = "";
  if (d.missing) badge = '<span class="tree-badge warn" title="源文件已丢失">!</span>';
  else if (d.indexed_at)
    badge = `<span class="tree-badge ai" title="已 AI 索引 · ${d.tag_count} 标签"></span>`;
  return `
    <div class="nav-item tree-doc${active}" data-doc="${d.id}" style="padding-left:${pad}px" title="${esc(d.source_path)}">
      <span class="nav-icon">${icFile}</span><span class="nav-label">${esc(d.title)}</span>${badge}
    </div>`;
}

/** Minimize the sidebar to an icon rail (kept visible), or restore it. */
function applySidebarMin(min: boolean): void {
  state.sidebarMin = min;
  byId("app").classList.toggle("sidebar-min", min);
  localStorage.setItem("td-sidebar-min", min ? "1" : "0");
}

/** Collapse every expanded folder in both the 未整理 and 整理 trees. */
function collapseAllFolders(): void {
  state.expandedFolders.clear();
  renderDocList();
}

/** Switch the middle Explorer between the 未整理 and 整理 collections. */
function setActiveSection(s: "inbox" | "organized"): void {
  state.activeSection = s;
  localStorage.setItem("td-active-section", s);
  renderSidebar();
  renderDocList();
}

/** Reflect the open document in the window/page title (native + self-drawn strip). */
function setWindowTitle(): void {
  const docTitle = state.open?.document.title;
  const title = docTitle ? `${docTitle} — Tracedown` : "Tracedown";
  document.title = title;
  void getCurrentWindow().setTitle(title).catch(() => {});
  const el = document.getElementById("win-title");
  if (el) el.textContent = title;
}

/** Toggle the middle file-list column (immersive reading); only bites while a doc is open. */
function toggleDocList(): void {
  state.docListHidden = !state.docListHidden;
  localStorage.setItem("td-doclist-hidden", state.docListHidden ? "1" : "0");
  applyDocListHidden();
  renderViewer();
}

/** Hide the doclist column only when it makes sense (a document is open). */
function applyDocListHidden(): void {
  byId("app").classList.toggle("doclist-hidden", state.docListHidden && !!state.open);
}

// The left column is now a slim menu bar (global actions only). The file/folder
// directory lives in the middle column (renderDocList), VSCode-style.
function renderSidebar(): void {
  const sidebar = byId("sidebar");
  const min = state.sidebarMin;
  sidebar.innerHTML = `
    <div class="titlebar" data-tauri-drag-region>
      ${brandMark}<span class="brand">Tracedown</span>
      <button id="btn-sidebar-toggle" class="titlebar-toggle" title="${min ? "展开侧栏" : "最小化侧栏"}">${min ? icPanelExpand : icPanelCollapse}</button>
    </div>
    <div class="sidebar-actions">
      <button id="btn-import" class="btn primary">${icImport}<span>导入文件</span></button>
      <button id="btn-import-dir" class="btn ghost" title="扫描目录中的 Markdown 并按结构导入">${icFolderImport}<span>导入文件夹</span></button>
    </div>
    <nav class="nav">
      <div class="nav-item${state.activeSection === "inbox" ? " active" : ""}" data-section="inbox">
        <span class="nav-icon">${icInbox}</span><span class="nav-label">未整理</span>
      </div>
      <div class="nav-item${state.activeSection === "organized" ? " active" : ""}" data-section="organized">
        <span class="nav-icon">${icOrganized}</span><span class="nav-label">整理</span>
      </div>
      <div class="nav-sep"></div>
      <div class="nav-item" id="nav-search">
        <span class="nav-icon">${icSearch}</span><span class="nav-label">搜索</span><span class="nav-kbd">Cmd K</span>
      </div>
      <div class="nav-item" id="nav-graph">
        <span class="nav-icon">${icGraph}</span><span class="nav-label">知识图谱</span>
      </div>
    </nav>
    <div class="sidebar-foot">
      <button id="btn-settings" class="btn ghost" title="设置 / 主题">${icSettings}<span>设置</span></button>
    </div>`;

  byId("btn-sidebar-toggle").addEventListener("click", () => applySidebarMin(!state.sidebarMin));
  byId("btn-import").addEventListener("click", () => void importViaDialog());
  byId("btn-import-dir").addEventListener("click", () => void importDirViaDialog());
  byId("btn-settings").addEventListener("click", () => openSettings());
  byId("nav-graph").addEventListener("click", () => void openGraph());
  byId("nav-search").addEventListener("click", () => openSearch());

  sidebar.querySelectorAll<HTMLElement>("[data-section]").forEach((el) => {
    el.addEventListener("click", () =>
      setActiveSection(el.dataset.section === "organized" ? "organized" : "inbox"),
    );
  });
}

// ---------------------------------------------------------------------------
// rendering — document list
// ---------------------------------------------------------------------------

function folderPathLabel(folderId: number | null): string {
  if (folderId === null) return "未分类";
  const parts: string[] = [];
  let cur: Folder | undefined = state.folders.find((f) => f.id === folderId);
  while (cur) {
    parts.unshift(cur.name);
    const parent = cur.parent_id;
    cur = parent === null ? undefined : state.folders.find((f) => f.id === parent);
  }
  return parts.join(" / ");
}

function moveSubmenu(docId: number): MenuItem[] {
  const items: MenuItem[] = [
    { label: "未分类", onClick: () => void moveDoc(docId, null) },
  ];
  for (const f of state.folders) {
    items.push({
      label: folderPathLabel(f.id),
      onClick: () => void moveDoc(docId, f.id),
    });
  }
  return items;
}

// ---------------------------------------------------------------------------
// rendering — middle column: VSCode-style Explorer tree (folders + files)
// ---------------------------------------------------------------------------

function renderDocList(): void {
  const panel = byId("doclist");
  const sec = state.activeSection;
  const isInbox = sec === "inbox";
  const title = isInbox ? "未整理" : "整理";
  const headIcon = isInbox ? icInbox : icOrganized;

  // The middle shows the tree of whichever collection the left bar selected.
  let body: string;
  if (isInbox) {
    body =
      folderChildren(null, false)
        .map((f) => renderTreeFolder(f, 0, false))
        .join("") +
      docsInFolder(null)
        .map((d) => renderTreeDoc(d, 0))
        .join("");
    if (!body) {
      body =
        state.documents.length === 0 && state.folders.length === 0
          ? '<div class="empty-hint">把 .md 拖进窗口,或点左侧「导入文件」</div>'
          : '<div class="nav-empty">未整理为空</div>';
    }
  } else {
    body =
      folderChildren(null, true)
        .map((f) => renderTreeFolder(f, 0, true))
        .join("") ||
      '<div class="nav-empty">右键未整理的文件夹可移入此处,或在此新建文件夹</div>';
  }

  panel.innerHTML = `
    <div class="doclist-header">
      <span class="doclist-title"><span class="header-icon">${headIcon}</span>${title}</span>
      <span class="explorer-actions">
        <button id="btn-collapse-all" class="section-act" title="收起全部文件夹">${icCollapseAll}</button>
        ${isInbox ? `<button id="btn-organize" class="section-act wide" title="AI 整理未整理文档">AI</button>` : ""}
        <button id="btn-newfolder" class="section-act" title="新建文件夹">${icFolderPlus}</button>
      </span>
    </div>
    <div class="doc-scroll explorer-scroll">${body}</div>`;

  byId("btn-collapse-all").addEventListener("click", () => collapseAllFolders());
  document.getElementById("btn-organize")?.addEventListener("click", () => void openOrganize());
  byId("btn-newfolder").addEventListener("click", () => void newFolder(null, !isInbox));

  panel.querySelectorAll<HTMLElement>("[data-folder]").forEach((el) => {
    const id = Number(el.dataset.folder);
    el.addEventListener("click", () => {
      if (state.expandedFolders.has(id)) state.expandedFolders.delete(id);
      else state.expandedFolders.add(id);
      renderDocList();
    });
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const folder = state.folders.find((f) => f.id === id);
      if (!folder) return;
      showMenu(e.clientX, e.clientY, [
        {
          label: folder.organized ? "移回未整理" : "移入整理",
          onClick: () => void toggleFolderOrganized(folder),
        },
        { label: "AI 分析此文件夹", onClick: () => void analyzeFolder(id) },
        { label: "向量计算此文件夹", onClick: () => void embedFolder(id) },
        { label: "新建子文件夹", onClick: () => void newFolder(id, folder.organized) },
        { label: "重命名", onClick: () => void renameFolderAction(folder) },
        { label: "删除", danger: true, onClick: () => void deleteFolderAction(folder) },
      ]);
    });
  });

  panel.querySelectorAll<HTMLElement>("[data-doc]").forEach((el) => {
    const id = Number(el.dataset.doc);
    el.addEventListener("click", () => void selectDocument(id));
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const doc = state.documents.find((d) => d.id === id);
      if (!doc) return;
      showMenu(e.clientX, e.clientY, [
        { label: doc.indexed_at ? "重新 AI 分析" : "AI 分析", onClick: () => void analyzeBatch([id]) },
        { label: "重命名", onClick: () => void renameDoc(doc) },
        { label: "移动到…", children: moveSubmenu(id) },
        {
          label: "导出当前版本",
          onClick: () => {
            if (doc.latest_hash) void exportCurrent(doc);
            else toast("该文档没有可导出的追踪版本");
          },
        },
        { label: "从库中移除", danger: true, onClick: () => void deleteDoc(doc) },
      ]);
    });
  });
}

async function exportCurrent(doc: Document): Promise<void> {
  const versions = await api.listVersions(doc.id);
  if (!versions.length) {
    toast("没有可导出的版本");
    return;
  }
  await exportVersionAction(versions[0].id, `${doc.title}.md`);
}

// ---------------------------------------------------------------------------
// rendering — viewer
// ---------------------------------------------------------------------------

function renderViewer(): void {
  const viewer = byId("viewer");
  const open = state.open;

  if (!open) {
    viewer.innerHTML = `
      <div class="viewer-empty">
        <div class="viewer-empty-mark">${brandMark}</div>
        <h2>Tracedown</h2>
        <p>选择左侧文档开始浏览。每次刷新若内容有变,会自动存一个带时间戳的版本。</p>
      </div>`;
    setWindowTitle();
    applyDocListHidden();
    return;
  }

  const doc = open.document;
  const onHistory = state.viewingVersionId !== null;

  // choose content + banner
  let body = "";
  let banner = "";
  if (open.refresh.status === "missing") {
    banner = `<div class="banner warn">源文件已丢失:<code>${esc(doc.source_path)}</code></div>`;
  } else if (open.refresh.status === "too_large" && state.viewingVersionId === null) {
    banner = `<div class="banner warn">文件超过 100MB,已放弃版本追踪。
      <button id="btn-preview-large" class="link-btn">仍要预览(前 2MB)</button></div>`;
  } else if (state.viewingVersionId !== null && state.versionContent !== null) {
    const isCap = state.viewingVersionId === -1;
    banner = isCap
      ? `<div class="banner">大文件预览(前 2MB) · <button id="btn-back-latest" class="link-btn">返回</button></div>`
      : `<div class="banner">正在查看历史版本 · <button id="btn-back-latest" class="link-btn">返回最新</button></div>`;
    body = renderMarkdown(state.versionContent);
  } else {
    body = renderMarkdown(open.content ?? "");
  }

  const historyBtn = `<button id="btn-history" class="btn ghost${state.showHistory ? " active" : ""}">${icHistory}<span>历史 (${doc.version_count})</span></button>`;

  const idx = state.openIndex;
  const summaryText = idx?.summary ?? doc.summary ?? "";
  const expanded = state.aiBarExpanded;
  // AI status sits inline on the title row as a compact chip.
  const aiChip = doc.indexed_at
    ? `<button class="ai-chip on${expanded ? " open" : ""}" id="ai-bar-toggle" title="${expanded ? "收起 AI 信息" : "展开 AI 摘要与标签"}">
         <span class="ai-chip-dot"></span>AI 索引 · ${doc.tag_count}
       </button>`
    : `<button class="ai-chip" id="btn-index" title="点击进行 AI 分析">未 AI 索引</button>`;
  // Expanded detail (summary + tags) drops below the bar only when indexed + open.
  const aiPanel =
    doc.indexed_at && expanded
      ? `<div class="ai-bar-body">
           <div class="ai-summary">${esc(summaryText)}</div>
           <div class="ai-tags">${(idx?.tags ?? [])
             .map((t) => `<span class="tag${state.embeddedTags.has(t) ? " embedded" : ""}">${esc(t)}</span>`)
             .join("")}</div>
           <div class="ai-bar-meta">已索引 ${fmtTime(doc.indexed_at)} · ${fmtTokens(doc.index_tokens)} token <button id="btn-reindex" class="link-btn">重新分析</button></div>
         </div>`
      : "";

  viewer.innerHTML = `
    <div class="viewer-bar" data-tauri-drag-region>
      <div class="viewer-head">
        <div class="viewer-title">${esc(doc.title)}</div>
        ${aiChip}
      </div>
      <div class="viewer-tools">
        <button id="btn-toggle-list" class="btn ghost icon-only${state.docListHidden ? " active" : ""}" title="${state.docListHidden ? "显示文件列" : "收起文件列"}">${icColumns}</button>
        <button id="btn-refresh" class="btn ghost" title="重新读取磁盘文件并比对">${icRefresh}<span>刷新</span></button>
        ${historyBtn}
        <button id="btn-fullscreen" class="btn ghost icon-only" title="全屏预览 (Cmd+V)">${icExpand}</button>
      </div>
    </div>
    ${banner}
    ${aiPanel}
    <div class="viewer-split">
      <article class="markdown-body${onHistory ? " historic" : ""}">${body}</article>
      ${state.showHistory ? renderHistoryPanel(open.versions, doc) : ""}
    </div>`;

  setWindowTitle();
  applyDocListHidden();

  byId("btn-toggle-list").addEventListener("click", () => toggleDocList());
  byId("btn-refresh").addEventListener("click", () => void manualRefresh());
  byId("btn-history").addEventListener("click", () => {
    state.showHistory = !state.showHistory;
    renderViewer();
  });
  byId("btn-fullscreen").addEventListener("click", () => void enterFullscreen());

  document.getElementById("ai-bar-toggle")?.addEventListener("click", () => {
    state.aiBarExpanded = !state.aiBarExpanded;
    renderViewer();
  });
  document.getElementById("btn-back-latest")?.addEventListener("click", () => void viewVersion(null));
  document.getElementById("btn-preview-large")?.addEventListener("click", () => void previewTooLarge(doc.id));
  document.getElementById("btn-index")?.addEventListener("click", () => void analyzeBatch([doc.id]));
  document.getElementById("btn-reindex")?.addEventListener("click", () => void analyzeBatch([doc.id]));

  // render mermaid diagrams inside the freshly injected content
  const article = viewer.querySelector<HTMLElement>(".markdown-body");
  if (article) void enhanceMermaid(article, isDark());

  // open external links in the system browser instead of navigating the app
  viewer.querySelectorAll<HTMLAnchorElement>(".markdown-body a[href]").forEach((a) => {
    a.addEventListener("click", (e) => {
      const href = a.getAttribute("href") ?? "";
      if (/^https?:\/\//i.test(href)) {
        e.preventDefault();
        void openUrl(href);
      }
    });
  });

  // history rows
  viewer.querySelectorAll<HTMLElement>("[data-version]").forEach((el) => {
    const vid = Number(el.dataset.version);
    el.addEventListener("click", () => void viewVersion(vid));
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      showMenu(e.clientX, e.clientY, [
        { label: "导出此版本", onClick: () => void exportVersionAction(vid, `${doc.title}.md`) },
      ]);
    });
  });
}

function renderHistoryPanel(versions: VersionMeta[], doc: Document): string {
  const rows = versions
    .map((v, i) => {
      const isLatest = i === 0;
      const active = state.viewingVersionId === v.id ? " active" : "";
      const cur = isLatest && state.viewingVersionId === null ? " active" : "";
      return `
        <div class="version-item${active}${cur}" data-version="${v.id}">
          <div class="version-dot"></div>
          <div class="version-info">
            <div class="version-time">${fmtTime(v.created_at)}${isLatest ? " · 最新" : ""}</div>
            <div class="version-sub">${fmtSize(v.size_bytes)} · ${v.content_hash.slice(0, 8)}</div>
          </div>
        </div>`;
    })
    .join("");
  return `
    <aside class="history-panel">
      <div class="history-header">版本历史</div>
      <div class="history-scroll">
        ${rows || '<div class="empty-hint">暂无版本</div>'}
      </div>
      ${!doc.tracking_enabled ? '<div class="history-foot">该文档未启用追踪</div>' : ""}
    </aside>`;
}

// ---------------------------------------------------------------------------
// drag & drop (import files from Finder/Explorer)
// ---------------------------------------------------------------------------

async function wireDragDrop(): Promise<void> {
  const overlay = byId("drop-overlay");
  await getCurrentWebview().onDragDropEvent((event) => {
    const p = event.payload;
    if (p.type === "enter" || p.type === "over") {
      overlay.classList.remove("hidden");
    } else if (p.type === "leave") {
      overlay.classList.add("hidden");
    } else if (p.type === "drop") {
      overlay.classList.add("hidden");
      if (p.paths && p.paths.length) void doImport(p.paths);
    }
  });
}

// ---------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------

async function init(): Promise<void> {
  try {
    state.aiSettings = await api.getAiSettings();
  } catch {
    state.aiSettings = {
      profiles: [],
      active_id: null,
      auto_analyze: false,
      concurrency: 3,
      embed_batch: 128,
      embed_concurrency: 8,
      embed_dim: 1024,
    };
  }
  {
    const ai = state.aiSettings;
    if (!ai.concurrency || ai.concurrency < 1) ai.concurrency = 3;
    if (!ai.embed_batch || ai.embed_batch < 1) ai.embed_batch = 128;
    if (!ai.embed_concurrency || ai.embed_concurrency < 1) ai.embed_concurrency = 8;
    if (!ai.embed_dim || ai.embed_dim < 1) ai.embed_dim = 1024;
  }
  try {
    state.embeddedTags = new Set(await api.listEmbeddedTags());
  } catch {
    state.embeddedTags = new Set();
  }
  // initial theme was applied by the inline script in index.html; sync the
  // ASCII background to it (only runs in cyber + dark).
  updateAsciiBg(getStyle() === "cyber" && getMode() === "dark");

  await loadFolders();
  await loadDocuments();
  renderSidebar();
  applySidebarMin(state.sidebarMin);
  renderDocList();
  renderViewer();
  await wireDragDrop();

  // Cmd+V / Ctrl+V toggles fullscreen preview of the current document; Esc exits.
  // (Safe to repurpose: this is a read-only viewer with no paste targets.)
  document.addEventListener("keydown", (e) => {
    const t = e.target as HTMLElement | null;
    const inEditable =
      !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      openSearch();
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "v" && !inEditable) {
      e.preventDefault();
      void toggleFullscreen();
    } else if (e.key === "Escape") {
      if (!byId("search-overlay").classList.contains("hidden")) {
        e.preventDefault();
        closeSearch();
      } else if (state.fullscreen) {
        e.preventDefault();
        void exitFullscreen();
      } else if (!byId("graph-view").classList.contains("hidden")) {
        e.preventDefault();
        if (!byId("graph-results").classList.contains("hidden")) {
          byId("graph-results").classList.add("hidden");
        } else {
          closeGraph();
        }
      }
    }
  });

  byId("search-input").addEventListener("input", (e) => {
    const q = (e.target as HTMLInputElement).value;
    if (searchTimer) window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => void runSearch(q), 250);
  });
  byId("search-overlay").addEventListener("mousedown", (e) => {
    if (e.target === byId("search-overlay")) closeSearch();
  });

  byId("organize-close").addEventListener("click", closeOrganize);
  byId("organize-apply").addEventListener("click", () => void doApplyOrganize());
  byId("chat-send").addEventListener("click", () => void sendChat());
  byId("chat-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void sendChat();
    }
  });
  byId("chat-min").addEventListener("click", () => {
    const min = byId("organize-chat").classList.toggle("min");
    byId("chat-min").textContent = min ? "展开" : "缩小";
  });

  byId("graph-close").addEventListener("click", closeGraph);
  byId("graph-search").addEventListener("input", (e) => {
    const q = (e.target as HTMLInputElement).value;
    if (graphSearchTimer) window.clearTimeout(graphSearchTimer);
    graphSearchTimer = window.setTimeout(() => runGraphSearch(q), 180);
  });
  // hide the results dropdown when clicking elsewhere in the graph view
  byId("graph-view").addEventListener("mousedown", (e) => {
    const t = e.target as HTMLElement;
    if (!t.closest(".graph-search-wrap")) byId("graph-results").classList.add("hidden");
  });
  // Right-click inside the graph canvas: intercept in the CAPTURE phase so we
  // beat force-graph's own contextmenu handling, then show our styled menu
  // (node-aware via the last hovered node).
  byId("graph-canvas").addEventListener(
    "contextmenu",
    (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!graphFg) return;
      showMenu(e.clientX, e.clientY, graphContextMenu(graphHoverNode));
    },
    true,
  );

  // graph preview drawer controls
  byId("gp-dock-left").addEventListener("click", () => setGraphPreviewSide("left"));
  byId("gp-dock-right").addEventListener("click", () => setGraphPreviewSide("right"));
  byId("gp-close").addEventListener("click", () => closeGraphPreview());
  byId("gp-open").addEventListener("click", () => {
    const id = graphPreviewDoc;
    if (id != null) {
      closeGraph();
      void selectDocument(id);
    }
  });
  window.addEventListener("resize", () => {
    const view = byId("graph-view");
    if (graphFg && !view.classList.contains("hidden")) {
      const c = byId("graph-canvas");
      graphFg.width(c.clientWidth).height(c.clientHeight);
    }
  });

  // files opened via Finder "Open With" on macOS
  await listen<Document[]>("files-opened", async () => {
    await loadDocuments();
    renderDocList();
    toast("已通过系统打开导入");
  });
}

void init();
