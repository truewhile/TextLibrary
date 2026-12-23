import "./style.css";
import { api, ApiError, getToken, setToken, type ItemKind, type ItemMeta, type Revision } from "./api";
import { createEditor, type EditorHandle } from "./editor";
import { confirmDialog, el, formatBytes, formatClock, promptDialog, timeAgo, toast } from "./ui";
import { createGroupPicker, createTagEditor, type GroupPickerHandle, type TagEditorHandle } from "./taxonomy-editor";
import { allGroupPaths, buildSections, collectTags, defaultCollapsedGroups, filterItems, isSectionHidden, type GroupSection } from "./taxonomy-view";
import { groupAncestors, normalizeGroup, parentGroup } from "../shared/taxonomy";
import { openGroupShareDialog as showGroupShareDialog, openShareDialog as showShareDialog } from "./share-dialog";
import {
  enhanceMarkdownCodeBlocks,
  isMarkdownLang,
  MD_VIEW_MODES,
  renderMarkdown,
  type MdViewMode,
} from "./md-preview";
import { formatDocument, formatSupport } from "./format";
import { diffLayout } from "./diff-layout";
import {
  THEME_OPTIONS,
  getResolvedTheme,
  getThemePreference,
  initTheme,
  onThemeChange,
  setThemePreference,
  type ThemePreference,
} from "./theme";
import {
  DEFAULT_MAX_UPLOAD_BYTES,
  binaryMimeFor,
  looksBinary,
  planUploads,
  type UploadPlan,
} from "./upload";
import {
  EXCEL_MIME,
  WORD_MIME,
  binaryKindLabel,
  mountBinaryViewer,
  type BinaryViewerHandle,
} from "./binary-view";

const DOC_LANGS = ["markdown", "text", "json", "yaml"];
const SCRIPT_LANGS = ["javascript", "typescript", "shell", "python", "powershell", "text"];
const MD_VIEW_STORAGE_KEY = "textlibrary.mdViewMode";
const WRAP_STORAGE_KEY = "textlibrary.wrapMode";
const SIDEBAR_STORAGE_KEY = "textlibrary.sidebarCollapsed";

/**
 * `scroll`（默认）让超长行溢出到横向滚动条；`wrap` 软换行。
 */
type WrapMode = "wrap" | "scroll";

const WRAP_MODES: { id: WrapMode; label: string; title: string }[] = [
  { id: "wrap", label: "换行", title: "超长行自动换行，全部内容一眼可见" },
  { id: "scroll", label: "横滑", title: "超长行不换行，溢出部分用底部横向滚动条查看（默认）" },
];

initTheme();

type SaveState = "clean" | "dirty" | "saving" | "error";

function hasUnsavedChanges(): boolean {
  return state.saveState === "dirty" || state.saveState === "error" || state.saveState === "saving";
}

type AppState = {
  items: ItemMeta[];
  filtered: ItemMeta[];
  active: ItemMeta | null;
  draft: boolean;
  saveState: SaveState;
  statusText: string;
  search: string;
  selectedTags: Set<string>;
  collapsedGroups: Set<string>;
  /** Persisted sidebar order for group paths; unlisted paths sort alphabetically after these. */
  groupOrder: string[];
  loading: boolean;
  truncated: boolean;
  listLimit: number;
  /** Body cap advertised by the Worker (MAX_BODY), used by the upload planner. */
  maxBody: number;
};

const state: AppState = {
  items: [],
  filtered: [],
  active: null,
  draft: false,
  saveState: "clean",
  statusText: "",
  search: "",
  selectedTags: new Set(),
  collapsedGroups: new Set(),
  groupOrder: [],
  loading: false,
  truncated: false,
  listLimit: 5000,
  maxBody: DEFAULT_MAX_UPLOAD_BYTES,
};

const root = document.querySelector<HTMLDivElement>("#app")!;

let editor: EditorHandle | null = null;
let binaryViewer: BinaryViewerHandle | null = null;
let listHost: HTMLElement | null = null;
let titleInput: HTMLInputElement | null = null;
let kindSelect: HTMLSelectElement | null = null;
let langSelect: HTMLSelectElement | null = null;
let statusHost: HTMLElement | null = null;
let saveBtn: HTMLButtonElement | null = null;
let saveBtnMobile: HTMLButtonElement | null = null;
let formatBtn: HTMLButtonElement | null = null;
let revBtn: HTMLButtonElement | null = null;
let deleteBtn: HTMLButtonElement | null = null;
let logoutBtn: HTMLButtonElement | null = null;
let downloadBtn: HTMLAnchorElement | null = null;
let shareBtn: HTMLButtonElement | null = null;
let groupPicker: GroupPickerHandle | null = null;
let tagEditor: TagEditorHandle | null = null;
let tagFilterHost: HTMLElement | null = null;
let metaRow: HTMLElement | null = null;
let searchInput: HTMLInputElement | null = null;
let viewModeHost: HTMLElement | null = null;
let wrapHost: HTMLElement | null = null;
let previewHost: HTMLElement | null = null;
let editorWrap: HTMLElement | null = null;
let mdViewMode: MdViewMode = loadMdViewMode();
let wrapMode: WrapMode = loadWrapMode();
/**
 * Below this width the sidebar is a drawer and a two-pane Markdown preview is
 * too narrow to read, so "分栏" collapses back to the editor.
 */
const COMPACT_QUERY = "(max-width: 760px)";
const compactMq = window.matchMedia(COMPACT_QUERY);
let shellEl: HTMLElement | null = null;
let navToggleBtn: HTMLButtonElement | null = null;
/** Guards the format button against a second click while a format is running. */
let formatting = false;

/**
 * The sidebar is an off-canvas drawer below the tablet breakpoint. The class on
 * `.shell` drives both the slide-in panel and its backdrop, so opening and
 * closing stay in sync with one piece of state.
 */
function setNavOpen(open: boolean) {
  if (!shellEl) return;
  shellEl.classList.toggle("nav-open", open);
  navToggleBtn?.setAttribute("aria-expanded", open ? "true" : "false");
  syncNavToggle();
}

function closeNav() {
  setNavOpen(false);
}

/**
 * Desktop collapse is a separate axis from the phone drawer: on wide screens
 * the sidebar is a grid column that can be folded away to give the editor the
 * full width. The preference is stored so it survives reloads.
 */
function isDesktopSidebarCollapsed(): boolean {
  return shellEl?.classList.contains("nav-collapsed") ?? false;
}

function setDesktopSidebarCollapsed(collapsed: boolean) {
  if (!shellEl) return;
  shellEl.classList.toggle("nav-collapsed", collapsed);
  localStorage.setItem(SIDEBAR_STORAGE_KEY, collapsed ? "1" : "0");
  syncNavToggle();
  // The editor gains or loses a column, so CodeMirror has to re-measure.
  queueMicrotask(() => editor?.view.requestMeasure());
}

function loadDesktopSidebarCollapsed(): boolean {
  return localStorage.getItem(SIDEBAR_STORAGE_KEY) === "1";
}

/**
 * One button drives both layouts: below the breakpoint it opens the drawer,
 * above it it folds the sidebar column away.
 */
function toggleSidebar() {
  if (compactMq.matches) {
    setNavOpen(!shellEl?.classList.contains("nav-open"));
    return;
  }
  setDesktopSidebarCollapsed(!isDesktopSidebarCollapsed());
}

/** Reflect the current layout in the button's glyph, label and aria state. */
function syncNavToggle() {
  if (!navToggleBtn) return;
  if (compactMq.matches) {
    // The drawer already has its own ✕ close button, so this one stays ☰ and
    // only reports state through aria-expanded.
    const open = shellEl?.classList.contains("nav-open") ?? false;
    navToggleBtn.textContent = "☰";
    navToggleBtn.setAttribute("aria-label", open ? "关闭目录" : "打开目录");
    navToggleBtn.setAttribute("aria-expanded", open ? "true" : "false");
    navToggleBtn.title = open ? "关闭目录" : "打开目录";
    return;
  }
  const collapsed = isDesktopSidebarCollapsed();
  navToggleBtn.textContent = "☰";
  navToggleBtn.setAttribute("aria-label", collapsed ? "展开目录" : "收起目录");
  navToggleBtn.setAttribute("aria-expanded", collapsed ? "false" : "true");
  navToggleBtn.title = collapsed ? "展开目录" : "收起目录";
}

function loadWrapMode(): WrapMode {
  const saved = localStorage.getItem(WRAP_STORAGE_KEY);
  // 横滑是默认：超长行不换行，靠底部横向滚动条查看。
  return saved === "wrap" ? "wrap" : "scroll";
}

function saveWrapMode(mode: WrapMode) {
  wrapMode = mode;
  localStorage.setItem(WRAP_STORAGE_KEY, mode);
}

function loadMdViewMode(): MdViewMode {
  const saved = localStorage.getItem(MD_VIEW_STORAGE_KEY);
  if (saved === "edit" || saved === "preview" || saved === "split") return saved;
  return "edit";
}

function saveMdViewMode(mode: MdViewMode) {
  mdViewMode = mode;
  localStorage.setItem(MD_VIEW_STORAGE_KEY, mode);
}

function createThemeToggle(): HTMLElement {
  const host = el("div", {
    class: "theme-toggle",
    role: "radiogroup",
    ariaLabel: "外观主题",
  });

  const buttons = new Map<ThemePreference, HTMLButtonElement>();

  const paint = () => {
    const pref = getThemePreference();
    const resolvedLabel = getResolvedTheme() === "dark" ? "夜晚" : "日间";
    for (const option of THEME_OPTIONS) {
      const button = buttons.get(option.id);
      if (!button) continue;
      const active = pref === option.id;
      button.classList.toggle("active", active);
      button.setAttribute("aria-checked", active ? "true" : "false");
      button.title =
        option.id === "system" ? `${option.title}（当前：${resolvedLabel}）` : option.title;
    }
  };

  for (const option of THEME_OPTIONS) {
    const icon = el("span", { class: "theme-toggle-icon" }, [option.icon]);
    icon.setAttribute("aria-hidden", "true");
    const button = el(
      "button",
      {
        type: "button",
        class: "theme-toggle-btn",
        role: "radio",
        title: option.title,
        onclick: () => setThemePreference(option.id),
      },
      [icon, el("span", {}, [option.label])],
    );
    buttons.set(option.id, button);
    host.append(button);
  }

  paint();
  const stop = onThemeChange(() => {
    if (!host.isConnected) {
      stop();
      return;
    }
    paint();
  });
  return host;
}

function slugify(title: string): string {
  const cleaned = title
    .trim()
    .toLowerCase()
    .replace(/[\\/:*?"<>|%\s]+/g, "-")
    .replace(/[^\p{L}\p{N}._-]/gu, "")
    .replace(/-{2,}/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 64);
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.endsWith(".")) return "";
  return /[\p{L}\p{N}]/u.test(cleaned) ? cleaned : "";
}

function currentValue(): string {
  return editor?.getValue() ?? "";
}

function langsFor(kind: ItemKind): string[] {
  return kind === "doc" ? DOC_LANGS : SCRIPT_LANGS;
}

/* ------------------------------- render shell ------------------------------ */

function renderGate(message?: string) {
  disposeEditor();

  const input = el("input", {
    class: "field",
    type: "password",
    placeholder: "ADMIN_TOKEN",
    autocomplete: "current-password",
  });
  input.value = getToken();

  const form = el("form", { class: "row" });
  const submitBtn = el("button", { class: "btn btn-primary", type: "submit" }, ["解锁"]);
  form.append(input, submitBtn);

  let busy = false;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy) return;
    const token = input.value.trim();
    if (!token) {
      toast("请输入令牌", "err");
      input.focus();
      return;
    }
    busy = true;
    submitBtn.disabled = true;
    submitBtn.textContent = "验证中…";
    setToken(token);
    try {
      await api.ping();
      busy = false;
      void boot();
    } catch (error) {
      busy = false;
      submitBtn.disabled = false;
      submitBtn.textContent = "解锁";
      setToken("");
      toast(error instanceof ApiError && error.status === 401 ? "令牌无效" : "连接失败", "err");
      input.focus();
    }
  });

  root.replaceChildren(
    el("div", { class: "gate" }, [
      el("div", { class: "gate-card" }, [
        el("div", { class: "gate-theme" }, [createThemeToggle()]),
        el("h1", {}, ["TextLibrary"]),
        el("p", {}, ["存放脚本与文档的 Cloudflare Worker。输入管理令牌以解锁编辑器。"]),
        form,
        message ? el("div", { class: "modal-error", style: "margin:14px 0 0" }, [message]) : null,
        el("div", { class: "gate-hint" }, [
          "令牌保存在本机 localStorage，仅随请求头发送到本 Worker。",
          "未分享的条目只有登录后才能通过 /d/<slug> 下载；创建分享后 /s/ 链接公开可访问。",
        ]),
      ]),
    ]),
  );

  queueMicrotask(() => input.focus());
}

function renderShell() {
  listHost = el("div", { class: "item-list" });

  kindSelect = el("select", { class: "field" });
  langSelect = el("select", { class: "field" });
  titleInput = el("input", {
    class: "title-input",
    placeholder: "未命名",
    spellcheck: false,
  });
  titleInput.addEventListener("input", () => {
    if (!state.active) return;
    markDirty();
    renderList();
  });

  kindSelect.addEventListener("change", () => {
    const kind = kindSelect!.value as ItemKind;
    const langs = langsFor(kind);
    langSelect!.replaceChildren(...langs.map((l) => el("option", { value: l }, [l])));
    const preferred = kind === "doc" ? "markdown" : "shell";
    langSelect!.value = langs.includes(preferred) ? preferred : langs[0];
    editor?.setMode(kind, langSelect!.value);
    markDirty();
    updateDownloadHref();
    syncMdViewUi();
    syncFormatButton();
  });

  langSelect.addEventListener("change", () => {
    const kind = (kindSelect?.value as ItemKind) ?? "doc";
    editor?.setMode(kind, langSelect!.value);
    markDirty();
    updateDownloadHref();
    syncMdViewUi();
    syncFormatButton();
  });

  groupPicker = createGroupPicker("");
  groupPicker.onChange(() => {
    if (!state.active) return;
    markDirty();
  });

  tagEditor = createTagEditor([]);
  tagEditor.onChange(() => {
    if (!state.active) return;
    markDirty();
    renderList();
  });

  metaRow = el("div", { class: "meta-row" }, [
    el("div", { class: "meta-field" }, [
      el("span", { class: "meta-label" }, ["分组"]),
      groupPicker.root,
    ]),
    el("div", { class: "meta-field meta-field-grow" }, [
      el("span", { class: "meta-label" }, ["标签"]),
      tagEditor.root,
    ]),
  ]);

  searchInput = el("input", {
    class: "field",
    placeholder: "搜索标题、slug、分组、标签…",
    spellcheck: false,
  });
  searchInput.addEventListener("input", () => {
    state.search = searchInput!.value.trim().toLowerCase();
    renderList();
  });

  tagFilterHost = el("div", { class: "tag-filter" });

  formatBtn = el("button", {
    class: "btn topbar-secondary",
    title: "格式化整个文档",
    onclick: () => void runFormat(),
  }, ["格式化"]);
  const makeSaveBtn = (extra: string) =>
    el("button", { class: `btn btn-primary ${extra}`, onclick: () => void save() }, ["保存"]);
  saveBtn = makeSaveBtn("save-btn-desktop");
  saveBtnMobile = makeSaveBtn("save-btn-mobile");
  revBtn = el("button", { class: "btn topbar-secondary", onclick: () => void openRevisions() }, ["历史版本"]);
  downloadBtn = el("a", { class: "btn topbar-secondary" }, ["下载"]);
  shareBtn = el("button", {
    class: "btn topbar-secondary",
    title: "创建自定义下载分享链接",
    onclick: () => openShareDialog(),
  }, ["分享"]);
  const deleteBtnVar = el("button", {
    class: "btn btn-ghost btn-danger topbar-secondary",
    onclick: () => void removeActive(),
  }, ["删除"]);
  deleteBtn = deleteBtnVar;
  const logoutBtnVar = el("button", {
    class: "btn btn-ghost topbar-secondary",
    title: "清除本机令牌",
    onclick: () => {
      // Drop the /d + /v session cookie along with the local token.
      void api.logout().catch(() => {});
      setToken("");
      renderGate();
    },
  }, ["退出"]);
  logoutBtn = logoutBtnVar;

  statusHost = el("span", { class: "status" });
  viewModeHost = el("div", {
    class: "view-mode-toggle hidden",
    role: "radiogroup",
    ariaLabel: "Markdown 视图",
  });
  wrapHost = el("div", {
    class: "view-mode-toggle",
    role: "radiogroup",
    ariaLabel: "长行显示方式",
  });
  previewHost = el("div", {
    class: "md-preview",
    tabIndex: 0,
    ariaLabel: "Markdown 预览",
  });
  editorWrap = el("div", { class: "editor-wrap is-edit" }, [
    el("div", { class: "cm-host" }),
    previewHost,
  ]);

  const navToggle = el("button", {
    class: "icon-button nav-toggle",
    type: "button",
    onclick: () => toggleSidebar(),
  }, ["☰"]);
  navToggle.setAttribute("aria-label", "收起目录");
  navToggle.setAttribute("aria-expanded", "true");
  navToggleBtn = navToggle;

  const navClose = el("button", {
    class: "icon-button nav-close",
    type: "button",
    onclick: () => closeNav(),
  }, ["✕"]);
  navClose.setAttribute("aria-label", "关闭目录");

  const moreBtn = el("button", {
    class: "icon-button more-btn",
    type: "button",
    title: "更多操作",
    onclick: () => openMoreSheet(),
  }, ["⋯"]);
  moreBtn.setAttribute("aria-label", "更多操作");

  // Everything that used to sit in one wrapping row. The group is `display:
  // contents` on desktop so the children keep their original order, and becomes
  // one horizontally scrollable strip under the title on phones.
  const actions = el("div", { class: "topbar-actions" }, [
    kindSelect,
    langSelect,
    wrapHost,
    viewModeHost,
    statusHost,
    downloadBtn,
    shareBtn,
    revBtn,
    formatBtn,
    saveBtn,
    deleteBtn,
    logoutBtn,
  ]);

  shellEl = el("div", { class: "shell" }, [
    el("aside", { class: "sidebar" }, [
      el("div", { class: "brand" }, [
        el("div", { class: "brand-mark" }, ["⚡"]),
        el("div", { class: "brand-text" }, [
          el("div", { class: "brand-title" }, ["TextLibrary"]),
          el("div", { class: "brand-sub" }, ["脚本与文档库"]),
        ]),
        navClose,
      ]),
      el("div", { class: "theme-toggle-row" }, [createThemeToggle()]),
      el("div", { class: "sidebar-tools" }, [
        createNewControl(),
        createUploadControl(),
        searchInput,
      ]),
      tagFilterHost,
      listHost,
    ]),
    el("div", { class: "nav-backdrop", onclick: () => closeNav() }),
    el("main", { class: "main" }, [
      el("header", { class: "topbar" }, [navToggle, titleInput, actions, saveBtnMobile, moreBtn]),
      metaRow,
      editorWrap,
    ]),
  ]);

  root.replaceChildren(shellEl);

  shellEl.classList.toggle("nav-collapsed", loadDesktopSidebarCollapsed());

  renderViewModeToggle();
  renderWrapToggle();
  setKindOptions(kindSelect, "doc");
  langSelect.replaceChildren(...DOC_LANGS.map((l) => el("option", { value: l }, [l])));
  langSelect.value = "markdown";
  setEnabled(false);
  syncTopbar();
  syncMdViewUi();
  applyWrapMode();
  syncNavToggle();
  renderList();
}

function renderViewModeToggle() {
  if (!viewModeHost) return;
  // Two panes do not fit a phone; "分栏" would only be a third name for the
  // preview, so the compact toolbar offers the two modes it can actually show.
  const modes = compactMq.matches
    ? MD_VIEW_MODES.filter((mode) => mode.id !== "split")
    : MD_VIEW_MODES;
  const current = compactMq.matches && mdViewMode === "split" ? "preview" : mdViewMode;
  viewModeHost.replaceChildren(
    ...modes.map((mode) =>
      el(
        "button",
        {
          type: "button",
          class: `view-mode-btn${current === mode.id ? " active" : ""}`,
          role: "radio",
          ariaChecked: current === mode.id ? "true" : "false",
          title: mode.title,
          onclick: () => setMdViewMode(mode.id),
        },
        [mode.label],
      ),
    ),
  );
}

function renderWrapToggle() {
  if (!wrapHost) return;
  wrapHost.replaceChildren(
    ...WRAP_MODES.map((mode) =>
      el(
        "button",
        {
          type: "button",
          class: `view-mode-btn${wrapMode === mode.id ? " active" : ""}`,
          role: "radio",
          ariaChecked: wrapMode === mode.id ? "true" : "false",
          title: mode.title,
          onclick: () => setWrapMode(mode.id),
        },
        [mode.label],
      ),
    ),
  );
}

/**
 * Long-line behaviour is one reader preference shared by every pane: the editor
 * and the Markdown preview must agree, or a line that wraps in one and scrolls
 * in the other reads as a rendering bug.
 */
function setWrapMode(mode: WrapMode) {
  if (wrapMode === mode) return;
  saveWrapMode(mode);
  renderWrapToggle();
  applyWrapMode();
  if (mode === "wrap") queueMicrotask(() => editor?.focus());
}

function applyWrapMode() {
  editor?.setWrap(wrapMode === "wrap");
  if (editorWrap) editorWrap.classList.toggle("is-scroll-x", wrapMode === "scroll");
  if (previewHost) previewHost.classList.toggle("is-scroll-x", wrapMode === "scroll");
}

function setMdViewMode(mode: MdViewMode) {
  if (!isMarkdownLang(langSelect?.value)) return;
  saveMdViewMode(mode);
  renderViewModeToggle();
  applyMdViewMode();
  refreshPreview();
  if (mode !== "preview") queueMicrotask(() => editor?.focus());
}

function syncMdViewUi() {
  const markdown = isMarkdownLang(langSelect?.value);
  viewModeHost?.classList.toggle("hidden", !markdown || !state.active);
  if (!markdown && mdViewMode !== "edit") {
    // Non-markdown langs keep the last preference stored, but always show the editor.
    applyMdViewMode("edit");
    return;
  }
  applyMdViewMode();
  refreshPreview();
}

function applyMdViewMode(override?: MdViewMode) {
  if (!editorWrap) return;
  let mode = override ?? (isMarkdownLang(langSelect?.value) ? mdViewMode : "edit");
  // On a phone a side-by-side preview leaves both panes unreadably narrow, so
  // the stored preference is kept but "分栏" is presented as the preview pane.
  if (mode === "split" && compactMq.matches) mode = "preview";
  editorWrap.classList.remove("is-edit", "is-preview", "is-split");
  editorWrap.classList.add(`is-${mode}`);
  // Request a layout pass so CodeMirror can resize after the pane toggles.
  queueMicrotask(() => editor?.view.requestMeasure());
}

function refreshPreview() {
  if (!previewHost) return;
  const markdown = isMarkdownLang(langSelect?.value);
  const showing = markdown && (mdViewMode === "preview" || mdViewMode === "split");
  if (!showing) return;
  const source = currentValue();
  if (!source.trim()) {
    previewHost.replaceChildren(el("div", { class: "md-preview-empty" }, ["开始编写 Markdown，预览会出现在这里。"]));
    return;
  }
  previewHost.innerHTML = renderMarkdown(source);
  enhanceMarkdownCodeBlocks(previewHost);
}

function setEnabled(enabled: boolean) {
  // Binary items are edited by their own viewer (or not at all), so the text
  // toolbar stays read-only for them. Group and tags are plain metadata and
  // stay editable for every kind; the topbar save button persists them along
  // with the viewer's payload (or metadata-only for non-editable binaries).
  const textEditable = enabled && !state.active?.binary;
  if (titleInput) titleInput.disabled = !textEditable;
  if (kindSelect) kindSelect.disabled = !textEditable;
  if (langSelect) langSelect.disabled = !textEditable;
  const canSave = enabled && (!state.active?.binary || binaryViewer !== null);
  if (saveBtn) saveBtn.disabled = !canSave;
  if (saveBtnMobile) saveBtnMobile.disabled = !canSave;
  if (statusHost) statusHost.classList.toggle("hidden", !enabled);
  groupPicker?.setDisabled(!enabled);
  tagEditor?.setDisabled(!enabled);
  metaRow?.classList.toggle("is-disabled", !enabled);
  syncFormatButton();
}

/**
 * Label the format button with the formatter that a click would run, and keep
 * it in place but disabled for languages without one — hiding it would make the
 * toolbar reflow every time the language changes.
 */
function syncFormatButton() {
  if (!formatBtn) return;
  const label = formatSupport(langSelect?.value);
  formatBtn.disabled = !label || !state.active || formatting;
  formatBtn.title = label
    ? `用 ${label} 格式化整个文档`
    : "当前语言没有可用的格式化器";
}

/**
 * Bottom sheet holding the actions that no longer fit in the phone toolbar.
 * Buttons are moved (not cloned) into the sheet, so their existing handlers and
 * enabled/disabled state keep working; `close` puts each one back where it was.
 */
function openMoreSheet() {
  if (!shellEl) return;
  const actionsHost = shellEl.querySelector<HTMLElement>(".topbar-actions");
  if (!actionsHost) return;

  const items: { node: HTMLElement; parent: Node; index: number }[] = [];
  const take = (node: HTMLElement | null) => {
    if (!node || !node.parentNode) return;
    const parent = node.parentNode;
    items.push({ node, parent, index: Array.prototype.indexOf.call(parent.childNodes, node) });
    node.classList.add("sheet-item");
  };
  take(downloadBtn);
  take(shareBtn);
  take(revBtn);
  take(formatBtn);
  take(deleteBtn);
  take(logoutBtn);
  const rows = items.map((item) => item.node);

  const backdrop = el("div", { class: "sheet-backdrop" });
  const panel = el("div", {
    class: "action-sheet",
    role: "dialog",
    ariaLabel: "更多操作",
    onclick: (event: MouseEvent) => event.stopPropagation(),
  }, [
    el("div", { class: "sheet-handle" }),
    el("div", { class: "sheet-title" }, ["更多操作"]),
    ...rows,
  ]);

  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") close();
  };
  // Close after the row's own handler has run: the handlers open dialogs through
  // `await confirmDialog(...)`, and detaching the button first would swallow the
  // click the user made.
  const onRowClick = () => setTimeout(close, 0);
  function close() {
    document.removeEventListener("keydown", onKey);
    for (const node of rows) {
      node.removeEventListener("click", onRowClick, true);
      node.classList.remove("sheet-item");
    }
    // Re-insert by recorded index rather than by saved sibling: the siblings were
    // themselves moved into the sheet, so a saved `nextSibling` may not be a
    // child of the original parent any more.
    const restored = [...items].sort((a, b) => a.index - b.index);
    for (const item of restored) {
      const reference = item.parent.childNodes[item.index] ?? null;
      item.parent.insertBefore(item.node, reference);
    }
    backdrop.remove();
    panel.remove();
  }
  backdrop.addEventListener("click", close);
  document.addEventListener("keydown", onKey);
  for (const node of rows) node.addEventListener("click", onRowClick, true);
  document.body.append(backdrop, panel);
}

function setKindOptions(select: HTMLSelectElement, kind: ItemKind) {
  select.replaceChildren(
    el("option", { value: "doc" }, ["文档"]),
    el("option", { value: "script" }, ["脚本"]),
  );
  select.value = kind;
}

/* -------------------------------- list ------------------------------------ */

function toggleTag(tag: string) {
  const key = tag.toLowerCase();
  if (state.selectedTags.has(key)) state.selectedTags.delete(key);
  else state.selectedTags.add(key);
  renderTagFilter();
  renderList();
}

function clearTagFilter() {
  state.selectedTags.clear();
  renderTagFilter();
  renderList();
}

function toggleGroup(path: string) {
  if (state.collapsedGroups.has(path)) state.collapsedGroups.delete(path);
  else state.collapsedGroups.add(path);
  renderList();
}

function renderTagFilter() {
  if (!tagFilterHost) return;
  const summaries = collectTags(state.items);
  if (!summaries.length) {
    tagFilterHost.replaceChildren();
    tagFilterHost.classList.add("hidden");
    return;
  }
  tagFilterHost.classList.remove("hidden");

  const chips = summaries.map(({ tag, count }) => {
    const selected = state.selectedTags.has(tag.toLowerCase());
    const chip = el("button", {
      class: `filter-chip${selected ? " selected" : ""}`,
      title: selected ? `取消筛选 ${tag}` : `只看标签 ${tag}`,
      onclick: () => toggleTag(tag),
    }, [el("span", {}, [tag]), el("span", { class: "filter-chip-count" }, [String(count)])]);
    chip.setAttribute("aria-pressed", selected ? "true" : "false");
    return chip;
  });

  const head =
    state.selectedTags.size > 0
      ? el("button", { class: "filter-clear", onclick: clearTagFilter }, ["清除筛选"])
      : null;

  tagFilterHost.replaceChildren(
    el("div", { class: "tag-filter-head" }, [el("span", {}, ["标签筛选"]), head ?? el("span", {})]),
    el("div", { class: "tag-filter-chips" }, chips),
  );
}

function renderItemNode(item: ItemMeta, inGroup: boolean): HTMLElement {
  const isActive = !state.draft && state.active?.slug === item.slug;
  const tags = item.tags.length
    ? el("div", { class: "item-tags" }, item.tags.map((tag) => {
        const selected = state.selectedTags.has(tag.toLowerCase());
        const chip = el("span", {
          class: `mini-tag${selected ? " selected" : ""}`,
          title: `筛选标签 ${tag}`,
          onclick: (event: MouseEvent) => {
            event.stopPropagation();
            toggleTag(tag);
          },
        }, [tag]);
        return chip;
      }))
    : null;

  const node = el("div", { class: `item${isActive ? " active" : ""}${inGroup ? " nested" : ""}` }, [
    el("div", { class: "item-name", title: item.slug }, [item.title || item.slug]),
    el("span", { class: `item-tag ${item.binary ? "binary" : item.kind}` }, [
      item.binary ? binaryKindLabel(item.mime) : item.kind === "doc" ? "文档" : "脚本",
    ]),
    el("div", { class: "item-meta" }, [
      el("span", { class: "item-slug", title: item.slug }, [item.slug]),
      el("span", {}, ["·"]),
      el("span", {}, [timeAgo(item.updatedAt)]),
      el("span", {}, ["·"]),
      el("span", {}, [formatBytes(item.size)]),
      item.shareCount > 0 ? el("span", { class: "item-shared", title: `已创建 ${item.shareCount} 个分享链接` }, ["已分享"]) : null,
    ]),
    tags,
  ]);
  node.addEventListener("click", () => void selectItem(item.slug));
  return node;
}

/** Merge a save/upload response into the sidebar list without dropping share markers. */
function upsertItem(meta: ItemMeta): ItemMeta {
  const prev = state.items.find((item) => item.slug === meta.slug);
  const next: ItemMeta = { ...meta, shareCount: meta.shareCount ?? prev?.shareCount ?? 0 };
  state.items = prev
    ? state.items.map((item) => (item.slug === meta.slug ? next : item))
    : [next, ...state.items];
  return next;
}

function renderSectionHeader(section: GroupSection): HTMLElement {
  const collapsed = state.collapsedGroups.has(section.path);
  const header = el("div", {
    class: `group-head depth-${Math.min(section.depth, 3)}${collapsed ? " collapsed" : ""}`,
  }, [
    el("span", { class: "group-caret" }, [collapsed ? "▸" : "▾"]),
    el("span", { class: "group-name", title: section.path || "未分组" }, [section.label]),
    el("span", { class: "group-count" }, [String(section.total)]),
  ]);

  if (section.path) {
    const siblings = groupSiblings(section.path);
    const siblingIndex = siblings.indexOf(section.path);
    const canMoveUp = siblingIndex > 0;
    const canMoveDown = siblingIndex >= 0 && siblingIndex < siblings.length - 1;

    const actionButton = (label: string, glyph: string, handler: () => void, disabled = false) => {
      const button = el("button", {
        class: "icon-btn",
        type: "button",
        title: `${label} ${section.path}`,
        disabled,
        onclick: (event: MouseEvent) => {
          event.stopPropagation();
          handler();
        },
      }, [glyph]);
      button.setAttribute("aria-label", `${label} ${section.path}`);
      return button;
    };

    const actions = el("span", { class: "group-actions" }, [
      actionButton("上移分组", "↑", () => moveGroup(section.path, -1), !canMoveUp),
      actionButton("下移分组", "↓", () => moveGroup(section.path, 1), !canMoveDown),
      actionButton("分享分组", "↗", () => {
        showGroupShareDialog(
          { path: section.path, total: section.total },
          () => void refreshShareMarks(),
        );
      }),
      actionButton("重命名分组", "✎", () => void renameGroup(section.path)),
    ]);
    header.append(actions);
  }

  header.addEventListener("click", () => toggleGroup(section.path));
  header.setAttribute("role", "button");
  header.setAttribute("aria-expanded", collapsed ? "false" : "true");
  header.tabIndex = 0;
  header.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.target !== header) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      toggleGroup(section.path);
    }
  });
  return header;
}

function renderList() {
  if (!listHost) return;
  state.filtered = filterItems(state.items, state.search, state.selectedTags);

  const draftNode = state.draft
    ? (() => {
        const draftName = titleInput?.value.trim() || "未命名";
        return el("div", { class: "item active" }, [
          el("div", { class: "item-name" }, [draftName]),
          el("span", { class: "item-tag" }, ["草稿"]),
          el("div", { class: "item-meta" }, ["尚未保存"]),
        ]);
      })()
    : null;

  if (state.loading && state.items.length === 0) {
    listHost.replaceChildren(el("div", { class: "empty-hint" }, ["加载中…"]));
    return;
  }

  if (!state.filtered.length && !state.draft) {
    const filtered = state.search !== "" || state.selectedTags.size > 0;
    listHost.replaceChildren(
      el("div", { class: "empty-hint" }, [
        filtered ? "没有匹配的条目" : "还没有内容。点击「+ 新建」开始写第一份脚本或文档。",
      ]),
    );
    return;
  }

  const children: HTMLElement[] = [];
  if (draftNode) children.push(draftNode);

  const sections = buildSections(state.filtered, state.groupOrder);
  for (const section of sections) {
    // While filtering, an empty branch is noise: only show sections that still
    // hold matches, and drop the synthetic "未分组" header in the flat case.
    const isFiltering = state.search !== "" || state.selectedTags.size > 0;
    if (isFiltering && section.items.length === 0) continue;
    if (isSectionHidden(section, state.collapsedGroups)) continue;

    if (section.path || sections.some((other) => other.path)) {
      children.push(renderSectionHeader(section));
    }
    if (state.collapsedGroups.has(section.path)) continue;
    for (const item of section.items) {
      children.push(renderItemNode(item, Boolean(section.path)));
    }
  }

  if (state.truncated) {
    children.push(
      el("div", { class: "empty-hint" }, [
        `条目过多，仅显示前 ${state.listLimit} 条。请用搜索缩小范围。`,
      ]),
    );
  }

  listHost.replaceChildren(...children);
}

/* ------------------------------- topbar sync ------------------------------- */

function syncTopbar() {
  const active = state.active;
  if (titleInput) titleInput.value = active?.title ?? (state.draft ? "" : "");
  if (kindSelect) kindSelect.value = active?.kind ?? "doc";
  if (langSelect) langSelect.value = active?.lang ?? "markdown";
  if (groupPicker) {
    groupPicker.setValue(active?.group ?? "");
    groupPicker.setOptions(allGroupPaths(state.items, state.groupOrder));
  }
  if (tagEditor) tagEditor.setTags(active?.tags ?? []);
  if (downloadBtn) {
    if (!active || state.draft) downloadBtn.classList.add("hidden");
    else {
      downloadBtn.classList.remove("hidden");
      downloadBtn.href = `/d/${encodeURIComponent(active.slug)}`;
    }
  }
  if (shareBtn) shareBtn.classList.toggle("hidden", !active || state.draft);
  renderStatus();
  syncMdViewUi();
  syncFormatButton();
}

function renderStatus() {
  if (!statusHost) return;
  const map: Record<SaveState, { cls: string; text: string }> = {
    clean: { cls: "saved", text: state.active ? `已保存 · ${timeAgo(state.active.updatedAt)}` : "就绪" },
    dirty: { cls: "dirty", text: "有未保存的修改" },
    saving: { cls: "dirty", text: "保存中…" },
    error: { cls: "error", text: state.statusText || "保存失败" },
  };
  const info = map[state.saveState];
  statusHost.replaceChildren(
    el("span", { class: `dot ${info.cls}` }),
    el("span", { class: "status-text" }, [info.text]),
  );
  statusHost.title = info.text;
}

function markDirty() {
  state.saveState = "dirty";
  renderStatus();
  document.title = "● TextLibrary · 脚本与文档";
}

function updateDownloadHref() {
  if (downloadBtn && state.active && !state.draft) {
    downloadBtn.href = `/d/${encodeURIComponent(state.active.slug)}`;
  }
}

function openShareDialog() {
  const active = state.active;
  if (!active || state.draft) {
    toast("请先保存条目，再创建分享链接");
    return;
  }
  showShareDialog(
    { slug: active.slug, title: active.title, size: active.size },
    () => void refreshShareMarks(),
  );
}

/** After a share link is created or removed, refresh the "已分享" markers. */
async function refreshShareMarks() {
  try {
    const { items, truncated, limit, maxBody, groupOrder } = await api.list();
    state.items = items;
    state.truncated = truncated;
    state.listLimit = limit;
    state.maxBody = maxBody;
    state.groupOrder = groupOrder ?? [];
    if (state.active && !state.draft) {
      const current = items.find((item) => item.slug === state.active!.slug);
      if (current) state.active = { ...state.active, shareCount: current.shareCount };
    }
    renderList();
  } catch {
    // A stale marker is not worth interrupting the share flow for.
  }
}

/* ------------------------------- groups ---------------------------------- */

/** All group paths sharing the same parent, in current sidebar order. */
function groupSiblings(path: string): string[] {
  const parent = parentGroup(path);
  return allGroupPaths(state.items, state.groupOrder).filter((entry) => parentGroup(entry) === parent);
}

let groupOrderSaveChain: Promise<void> = Promise.resolve();

/**
 * Persist reorders in click order so rapid clicks cannot let an earlier request
 * land after a later one and resurrect the old order.
 */
function persistGroupOrder(previous: string[], next: string[]) {
  groupOrderSaveChain = groupOrderSaveChain.then(async () => {
    try {
      await api.setGroupOrder(next);
    } catch (error) {
      if (state.groupOrder === next) {
        state.groupOrder = previous;
        renderList();
      }
      toast("保存分组顺序失败：" + (error as Error).message, "err");
    }
  });
}

function moveGroup(path: string, direction: -1 | 1) {
  const siblings = groupSiblings(path);
  const index = siblings.indexOf(path);
  if (index < 0) return;
  const target = siblings[index + direction];
  if (!target) return;

  const previous = state.groupOrder;
  const order = allGroupPaths(state.items, state.groupOrder);
  const from = order.indexOf(path);
  const to = order.indexOf(target);
  if (from < 0 || to < 0) return;
  [order[from], order[to]] = [order[to], order[from]];
  state.groupOrder = order;
  renderList();
  persistGroupOrder(previous, order);
}

async function renameGroup(from: string) {
  if (hasUnsavedChanges() && state.active?.group && (state.active.group === from || state.active.group.startsWith(from + "/"))) {
    const proceed = await confirmDialog(
      "当前条目有未保存的修改",
      `重命名会移动分组 ${from} 下的条目；当前条目未保存的正文与标签不会丢失，但需要先保存才能看到最新分组。`,
      "继续",
    );
    if (!proceed) return;
  }

  const next = await promptDialog(
    `重命名分组 ${from}`,
    "整棵子树会一起移动。留空表示把该分组下的条目改为未分组。",
    from,
    { label: "新分组路径", confirmLabel: "重命名", hint: "支持多级路径，如 ops/deploy" },
  );
  if (next === null) return;

  const parsed = normalizeGroup(next);
  if (!parsed.ok) {
    toast(parsed.error, "err");
    return;
  }
  if (parsed.value === from) return;

  try {
    const { moved } = await api.renameGroup(from, parsed.value);
    const { items, truncated, limit, maxBody, groupOrder } = await api.list();
    state.items = items;
    state.truncated = truncated;
    state.listLimit = limit;
    state.maxBody = maxBody;
    state.groupOrder = groupOrder ?? [];
    state.collapsedGroups.delete(from);
    if (state.active && !state.draft) {
      const refreshed = items.find((item) => item.slug === state.active!.slug);
      if (refreshed && refreshed.group !== state.active.group) {
        const hadUnsaved = hasUnsavedChanges();
        state.active = { ...state.active, group: refreshed.group };
        if (!hadUnsaved) state.saveState = "clean";
      }
    }
    syncTopbar();
    renderTagFilter();
    renderList();
    toast(`已移动 ${moved} 个条目`, "ok");
  } catch (error) {
    toast("重命名失败：" + (error as Error).message, "err");
  }
}

/* ------------------------------- operations ------------------------------- */

async function boot() {
  state.loading = true;
  renderShell();
  try {
    const { items, truncated, limit, maxBody, groupOrder } = await api.list();
    state.items = items;
    state.truncated = truncated;
    state.listLimit = limit;
    state.maxBody = maxBody;
    state.groupOrder = groupOrder ?? [];
    state.collapsedGroups = defaultCollapsedGroups(items);
    state.loading = false;
    renderTagFilter();
    renderList();
    if (items.length > 0) {
      await selectItem(items[0].slug, true);
    } else {
      editor?.focus();
    }
  } catch (error) {
    state.loading = false;
    if (error instanceof ApiError && error.status === 401) {
      setToken("");
      renderGate("令牌已失效，请重新输入。");
      return;
    }
    toast("加载列表失败：" + (error as Error).message, "err");
    renderList();
  }
}

function createEditorFor(content: string, kind: ItemKind, lang: string) {
  const host = root.querySelector<HTMLElement>(".cm-host");
  if (!host) return;
  disposeEditor();
  const handle = createEditor(
    host,
    { content, kind, lang, theme: getResolvedTheme(), wrap: wrapMode === "wrap" },
    () => {
      markDirty();
      refreshPreview();
    },
  );
  editor = handle;
  syncMdViewUi();
  applyWrapMode();
  if (mdViewMode !== "preview" || !isMarkdownLang(lang)) handle.focus();
}

function disposeEditor() {
  editor?.destroy();
  editor = null;
  binaryViewer?.dispose();
  binaryViewer = null;
}

async function selectItem(slug: string, initial = false) {
  if (!initial) closeNav();
  if (!initial && hasUnsavedChanges() && state.active) {
    const ok = await confirmDialog("放弃未保存的修改？", "当前条目有未保存的更改，切换后将丢失。");
    if (!ok) return;
  }

  const host = root.querySelector<HTMLElement>(".cm-host");
  if (!host) return;
  disposeEditor();
  host.replaceChildren();

  try {
    const item = await api.get(slug);
    state.active = item;
    state.draft = false;
    state.saveState = "clean";
    setEnabled(true);
    if (item.binary) {
      kindSelect!.replaceChildren(el("option", { value: "doc" }, ["文件"]));
      kindSelect!.value = "doc";
      langSelect!.replaceChildren(el("option", { value: "binary" }, ["binary"]));
      langSelect!.value = "binary";
      disposeEditor();
      binaryViewer = mountBinaryViewer({
        host,
        item,
        onSaved: (meta) => {
          state.active = { ...state.active!, ...meta };
          upsertItem(meta);
          syncTopbar();
          renderTagFilter();
          renderList();
        },
        onDirty: () => markDirty(),
        onReady: () => setEnabled(true),
      });
      setEnabled(true);
    } else {
      setKindOptions(kindSelect!, item.kind);
      langSelect!.replaceChildren(...langsFor(item.kind).map((l) => el("option", { value: l }, [l])));
      langSelect!.value = item.lang;
      createEditorFor(item.content, item.kind, item.lang);
    }
    syncTopbar();
    renderTagFilter();
    renderList();
    document.title = `${item.title} · TextLibrary`;
  } catch (error) {
    toast("读取失败：" + (error as Error).message, "err");
    if (state.items.length && initial) {
      state.active = null;
      syncTopbar();
    }
  }
}

async function createNew() {
  if (hasUnsavedChanges() && state.active) {
    const ok = await confirmDialog("放弃未保存的修改？", "当前条目有未保存的更改，新建后将丢失。");
    if (!ok) return;
  }
  const host = root.querySelector<HTMLElement>(".cm-host");
  if (!host) return;
  disposeEditor();
  host.replaceChildren();

  state.active = { slug: "", title: "", kind: "doc", lang: "markdown", group: "", tags: [], createdAt: "", updatedAt: "", size: 0, etag: "", shareCount: 0 };
  state.draft = true;
  state.saveState = "dirty";
  setEnabled(true);
  setKindOptions(kindSelect!, "doc");
  langSelect!.replaceChildren(...DOC_LANGS.map((l) => el("option", { value: l }, [l])));
  langSelect!.value = "markdown";
  createEditorFor("", "doc", "markdown");
  syncTopbar();
  renderTagFilter();
  titleInput?.focus();
  renderList();
  closeNav();
}

/* --------------------------- new document menu --------------------------- */

function createNewControl(): HTMLElement {
  const wrap = el("div", { class: "upload-wrap" });
  const button = el(
    "button",
    {
      type: "button",
      class: "btn btn-primary btn-sm",
      style: "height:30px",
      title: "新建文本、Word 或 Excel",
    },
    ["+ 新建"],
  );

  const menu = el("div", { class: "upload-menu" }, [
    el(
      "button",
      {
        type: "button",
        class: "upload-menu-item",
        onclick: () => {
          closeMenu();
          void createNew();
        },
      },
      ["文本文档"],
    ),
    el(
      "button",
      {
        type: "button",
        class: "upload-menu-item",
        onclick: () => {
          closeMenu();
          void createNewBinary("word");
        },
      },
      ["Word 文档"],
    ),
    el(
      "button",
      {
        type: "button",
        class: "upload-menu-item",
        onclick: () => {
          closeMenu();
          void createNewBinary("excel");
        },
      },
      ["Excel 表格"],
    ),
  ]);
  menu.hidden = true;

  const closeMenu = () => {
    menu.hidden = true;
    button.setAttribute("aria-expanded", "false");
  };

  button.setAttribute("aria-haspopup", "menu");
  button.setAttribute("aria-expanded", "false");
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    const open = menu.hidden;
    menu.hidden = !open;
    button.setAttribute("aria-expanded", open ? "true" : "false");
  });

  document.addEventListener("click", (event: MouseEvent) => {
    if (!wrap.contains(event.target as Node)) closeMenu();
  });

  wrap.append(button, menu);
  return wrap;
}

type BinaryCreate = "word" | "excel";

/** Builds a slug like `标题.docx`, trimming to the Worker's 64-char slug limit. */
function allocateBinarySlug(title: string, ext: string): string {
  const suffix = `.${ext}`;
  const base = (slugify(title) || `untitled-${Date.now().toString(36)}`).slice(0, 64 - suffix.length);
  const used = new Set(state.items.map((item) => item.slug));
  let candidate = `${base}${suffix}`;
  for (let i = 2; used.has(candidate); i++) {
    const tail = `-${i}`;
    candidate = `${base.slice(0, 64 - suffix.length - tail.length)}${tail}${suffix}`;
  }
  return candidate;
}

async function blankWordBlob(): Promise<Blob> {
  const { Document, Packer, Paragraph, TextRun } = await import("docx");
  const doc = new Document({
    sections: [{ children: [new Paragraph({ children: [new TextRun("")] })] }],
  });
  return new Blob([await Packer.toBlob(doc)], { type: WORD_MIME });
}

async function blankExcelBlob(): Promise<Blob> {
  const XLSX = await import("xlsx");
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([[""]]), "Sheet1");
  const out = XLSX.write(wb, { bookType: "xlsx", type: "array" }) as ArrayBuffer;
  return new Blob([out], { type: EXCEL_MIME });
}

async function createNewBinary(kind: BinaryCreate) {
  if (hasUnsavedChanges() && state.active) {
    const ok = await confirmDialog("放弃未保存的修改？", "当前条目有未保存的更改，新建后将丢失。");
    if (!ok) return;
    state.saveState = "clean";
  }

  const label = kind === "word" ? "Word 文档" : "Excel 表格";
  const ext = kind === "word" ? "docx" : "xlsx";
  const rawTitle = await promptDialog(
    `新建 ${label}`,
    "标题会用来生成文件名（自动加上扩展名）。",
    "",
    { label: "标题", confirmLabel: "创建", placeholder: "例如 季度报告", hint: `文件名形如 标题.${ext}` },
  );
  if (rawTitle === null) return;

  const title = rawTitle.trim().replace(/\.(docx|xlsx)$/i, "").trim() || "未命名";
  const slug = allocateBinarySlug(title, ext);

  try {
    toast(`正在创建 ${label}…`);
    const blob = kind === "word" ? await blankWordBlob() : await blankExcelBlob();
    const meta = await api.saveRaw(slug, blob, { title, group: "", tags: [] });
    upsertItem(meta);
    renderTagFilter();
    renderList();
    await selectItem(meta.slug);
    toast(`已创建 ${label}「${title}」`, "ok");
  } catch (error) {
    toast("创建失败：" + (error as Error).message, "err");
  }
}

/* --------------------------------- upload -------------------------------- */

let uploading = false;

function createUploadControl(): HTMLElement {
  const wrap = el("div", { class: "upload-wrap" });
  const button = el(
    "button",
    {
      type: "button",
      class: "btn btn-sm",
      style: "height:30px",
      title: "上传文件或文件夹；文件夹会按目录树自动建分组",
    },
    ["上传"],
  );

  const menu = el("div", { class: "upload-menu" }, [
    el(
      "button",
      {
        type: "button",
        class: "upload-menu-item",
        onclick: () => {
          closeMenu();
          fileInput.click();
        },
      },
      ["上传文件"],
    ),
    el(
      "button",
      {
        type: "button",
        class: "upload-menu-item",
        onclick: () => {
          closeMenu();
          folderInput.click();
        },
      },
      ["上传文件夹"],
    ),
  ]);
  menu.hidden = true;

  const fileInput = el("input", {
    type: "file",
    multiple: true,
    class: "upload-input",
    onchange: () => {
      // FileList is live: snapshot it before resetting the input, otherwise
      // clearing `value` empties the list we are about to upload.
      const list = Array.from(fileInput.files ?? []);
      fileInput.value = "";
      if (list.length) void runUpload(list);
    },
  });

  const folderInput = el("input", {
    type: "file",
    class: "upload-input",
    onchange: () => {
      const list = Array.from(folderInput.files ?? []);
      folderInput.value = "";
      if (list.length) void runUpload(list);
    },
  });
  folderInput.multiple = true;
  folderInput.setAttribute("webkitdirectory", "");
  folderInput.setAttribute("directory", "");

  const closeMenu = () => {
    menu.hidden = true;
    button.setAttribute("aria-expanded", "false");
  };

  const toggleMenu = () => {
    const open = menu.hidden;
    menu.hidden = !open;
    button.setAttribute("aria-expanded", open ? "true" : "false");
  };

  button.setAttribute("aria-haspopup", "menu");
  button.setAttribute("aria-expanded", "false");
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    toggleMenu();
  });

  const onDocClick = (event: MouseEvent) => {
    if (!wrap.contains(event.target as Node)) closeMenu();
  };
  document.addEventListener("click", onDocClick);

  wrap.append(button, menu, fileInput, folderInput);
  return wrap;
}

async function runUpload(fileList: Iterable<File>) {
  if (uploading) {
    toast("正在上传，请稍候");
    return;
  }

  const { plans, skipped } = planUploads(
    fileList,
    state.items.map((item) => item.slug),
    state.maxBody,
  );
  if (!plans.length) {
    const reason = skipped[0] ? `：${skipped[0].reason}` : "";
    toast(`没有可上传的文件${reason}`, "err");
    return;
  }

  uploading = true;
  let okCount = 0;
  const failed: string[] = [];
  const createdGroups = new Set<string>();
  toast(`正在上传 ${plans.length} 个文件…`);

  try {
    for (const plan of plans) {
      try {
        await uploadOne(plan);
        okCount++;
        if (plan.group) createdGroups.add(plan.group);
      } catch (error) {
        failed.push(`${plan.title}（${(error as Error).message}）`);
      }
    }
  } finally {
    uploading = false;
  }

  for (const group of createdGroups) {
    state.collapsedGroups.delete(group);
    for (const ancestor of groupAncestors(group)) state.collapsedGroups.delete(ancestor);
  }

  renderTagFilter();
  renderList();

  const bits: string[] = [];
  if (okCount) bits.push(`成功 ${okCount} 个`);
  if (createdGroups.size) bits.push(`分组 ${createdGroups.size} 个`);
  if (skipped.length) bits.push(`跳过 ${skipped.length} 个`);
  if (failed.length) bits.push(`失败 ${failed.length} 个`);

  if (failed.length && !okCount) {
    toast(`上传失败：${failed[0]}`, "err");
  } else if (failed.length) {
    toast(`${bits.join("，")}。首个失败：${failed[0]}`, "err");
  } else {
    toast(bits.join("，") || "上传完成", "ok");
  }
}

async function uploadOne(plan: UploadPlan) {
  if (plan.binary) {
    const blob = plan.file.type ? plan.file : new Blob([plan.file], { type: plan.mime });
    const meta = await api.saveRaw(plan.slug, blob, { title: plan.title, group: plan.group, tags: [] });
    upsertItem(meta);
    return;
  }
  const content = await plan.file.text();
  if (looksBinary(content)) {
    // Unknown extension with binary content: keep the original bytes as a raw item.
    const mime = binaryMimeFor(plan.slug) ?? plan.file.type ?? "application/octet-stream";
    const meta = await api.saveRaw(plan.slug, new Blob([plan.file], { type: mime }), {
      title: plan.title,
      group: plan.group,
      tags: [],
    });
    upsertItem(meta);
    return;
  }
  const meta = await api.save(plan.slug, {
    content,
    title: plan.title,
    kind: plan.kind,
    lang: plan.lang,
    group: plan.group,
    tags: [],
  });
  upsertItem(meta);
}

async function save(): Promise<boolean> {
  if (state.active?.binary) {
    const active = state.active;
    const title = titleInput?.value.trim() || active.title;
    const groupInput = normalizeGroup(groupPicker?.getValue() ?? "");
    const tags = tagEditor?.getTags() ?? [];
    if (!groupInput.ok) {
      toast(groupInput.error, "err");
      groupPicker?.root.querySelector("input")?.focus();
      return false;
    }
    state.saveState = "saving";
    renderStatus();
    let ok = false;
    if (binaryViewer?.save) {
      ok = await binaryViewer.save({ title, group: groupInput.value, tags });
    } else {
      try {
        const meta = await api.updateMeta(active.slug, {
          title,
          group: groupInput.value,
          tags,
          etag: active.etag,
        });
        state.active = { ...active, ...meta };
        upsertItem(meta);
        syncTopbar();
        renderTagFilter();
        renderList();
        toast("已保存", "ok");
        ok = true;
      } catch (error) {
        toast("保存失败：" + (error as Error).message, "err");
        ok = false;
      }
    }
    if (ok) {
      state.saveState = "clean";
      state.statusText = "";
      if (state.active) document.title = `${state.active.title} · TextLibrary`;
      renderStatus();
      renderList();
    } else {
      state.saveState = "error";
      state.statusText = "保存失败";
      renderStatus();
    }
    return ok;
  }
  const title = titleInput?.value.trim() ?? "";
  const kind = (kindSelect?.value as ItemKind) ?? "doc";
  const lang = langSelect?.value ?? "markdown";
  const groupInput = normalizeGroup(groupPicker?.getValue() ?? "");
  const tags = tagEditor?.getTags() ?? [];

  if (!title) {
    toast("请先填写标题", "err");
    titleInput?.focus();
    return false;
  }
  if (!groupInput.ok) {
    toast(groupInput.error, "err");
    groupPicker?.root.querySelector("input")?.focus();
    return false;
  }

  const slug = state.draft ? slugify(title) || `untitled-${Date.now().toString(36)}` : state.active!.slug;

  state.saveState = "saving";
  renderStatus();

  try {
    const meta = await api.save(slug, {
      content: currentValue(),
      title,
      kind,
      lang,
      group: groupInput.value,
      tags,
      etag: state.draft ? undefined : state.active!.etag,
    });

    state.active = upsertItem(meta);
    state.draft = false;
    state.saveState = "clean";
    state.statusText = "";
    // A brand-new group changes the sidebar shape, so it must follow the save.
    syncTopbar();
    renderTagFilter();
    renderList();
    document.title = `${meta.title} · TextLibrary`;
    toast("已保存", "ok");
    return true;
  } catch (error) {
    state.saveState = "error";
    state.statusText = (error as Error).message;
    renderStatus();
    if (error instanceof ApiError && error.status === 409) {
      toast("保存冲突：" + error.message, "err");
    } else {
      toast("保存失败：" + (error as Error).message, "err");
    }
    return false;
  }
}

/* --------------------------------- format -------------------------------- */

/**
 * Format the whole document in place.
 *
 * The result replaces the buffer as a single CodeMirror transaction, which is
 * what keeps undo working: one Ctrl+Z returns the file to its unformatted text
 * rather than replaying the edit token by token.
 *
 * Formatting deliberately does not save. It marks the document dirty like any
 * other edit, so the reader can review the result and undo it before committing.
 */
async function runFormat() {
  if (formatting) return;
  const lang = langSelect?.value ?? "";
  if (!state.active || !editor) return;

  const before = currentValue();
  const target = editor;
  formatting = true;
  syncFormatButton();
  if (saveBtn) saveBtn.disabled = true;

  try {
    const formatted = await formatDocument(lang, before);
    if (formatted === before) {
      toast("已经是格式化后的样子", "ok");
      return;
    }
    // The formatter's chunks take a moment to download on first use, and the
    // reader can switch items in that window. Writing into the old handle would
    // either throw (disposed view) or, worse, format the wrong document.
    if (editor !== target) return;
    target.setValue(formatted);
    markDirty();
    refreshPreview();
    toast(`已格式化 ${formatSupport(lang) ?? ""}`.trim(), "ok");
  } catch (error) {
    toast("格式化失败：" + (error as Error).message, "err");
  } finally {
    formatting = false;
    syncFormatButton();
    if (saveBtn) saveBtn.disabled = false;
  }
}

async function removeActive() {
  const active = state.active;
  if (!active) return;

  if (state.draft) {
    state.active = null;
    state.draft = false;
    state.saveState = "clean";
    const host = root.querySelector<HTMLElement>(".cm-host");
    disposeEditor();
    host?.replaceChildren();
    setEnabled(false);
    syncTopbar();
    renderList();
    document.title = "TextLibrary · 脚本与文档";
    return;
  }

  const ok = await confirmDialog(
    `删除 ${active.slug}？`,
    "条目及其全部历史版本都会被永久删除，无法恢复。",
    "永久删除",
  );
  if (!ok) return;

  try {
    await api.remove(active.slug);
    state.items = state.items.filter((item) => item.slug !== active.slug);
    state.active = state.items[0] ?? null;
    setEnabled(Boolean(state.active));
    const host = root.querySelector<HTMLElement>(".cm-host");
    disposeEditor();
    host?.replaceChildren();
    if (state.active) await selectItem(state.active.slug, true);
    else {
      state.saveState = "clean";
      syncTopbar();
      renderList();
      document.title = "TextLibrary · 脚本与文档";
    }
    toast("已删除", "ok");
  } catch (error) {
    toast("删除失败：" + (error as Error).message, "err");
  }
}

/* ------------------------------- revisions ------------------------------- */

async function openRevisions() {
  if (!state.active || state.draft) {
    toast("请先保存条目再查看历史版本");
    return;
  }
  const slug = state.active.slug;

  const backdrop = el("div", { class: "drawer-backdrop" });
  const body = el("div", { class: "drawer-body" }, [el("div", { class: "empty-hint" }, ["加载中…"])]);
  const drawer = el("aside", {
    class: "drawer",
    onclick: (event: MouseEvent) => event.stopPropagation(),
  }, [
    el("div", { class: "drawer-head" }, [
      el("h2", {}, ["历史版本"]),
      el("div", { class: "spacer", style: "flex:1" }),
      el("button", {
        class: "btn btn-ghost btn-sm",
        onclick: () => close(),
      }, ["关闭"]),
    ]),
    body,
  ]);

  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") close();
  };
  function close() {
    backdrop.remove();
    drawer.remove();
    document.removeEventListener("keydown", onKey);
  }
  backdrop.addEventListener("click", close);
  document.addEventListener("keydown", onKey);
  document.body.append(backdrop, drawer);

  try {
    const { revisions } = await api.revisions(slug);
    if (!revisions.length) {
      body.replaceChildren(el("div", { class: "empty-hint" }, ["还没有历史版本。每次保存都会生成一份快照。"]));
      return;
    }
    body.replaceChildren(
      ...revisions.map((rev: Revision) => {
        const viewBtn = el("button", { class: "btn btn-sm" }, ["查看"]);
        viewBtn.addEventListener("click", () => void previewRevision(slug, rev));
        const restoreBtn = el("button", { class: "btn btn-sm btn-primary" }, ["恢复"]);
        restoreBtn.addEventListener("click", async () => {
          const ok = await confirmDialog(
            "恢复这个版本？",
            "将用该快照覆盖当前内容；当前内容会先自动存为一份新的历史版本。",
            "恢复",
          );
          if (!ok) return;
          try {
            await api.restore(slug, rev.key);
            toast("已恢复", "ok");
            close();
            await selectItem(slug, true);
          } catch (error) {
            toast("恢复失败：" + (error as Error).message, "err");
          }
        });
        return el("div", { class: "rev" }, [
          el("span", { class: "rev-time" }, [formatClock(rev.savedAt)]),
          el("span", { class: "rev-size" }, [formatBytes(rev.size)]),
          viewBtn,
          restoreBtn,
        ]);
      }),
    );
  } catch (error) {
    body.replaceChildren(el("div", { class: "empty-hint" }, ["加载失败：" + (error as Error).message]));
  }
}

async function previewRevision(slug: string, rev: Revision) {
  try {
    const { content } = await api.revision(slug, rev.key);
    const current = currentValue();
    const active = state.active;
    // A revision can only be diffed against the same language it was saved with.
    const kind: ItemKind = active?.kind ?? "doc";
    const lang = active?.lang ?? "markdown";
    const layout = diffLayout();

    let destroyDiff: (() => void) | null = null;
    let closed = false;

    const diffHost = el("div", { class: "diff-host" });
    const backdrop = el("div", { class: "modal-backdrop" });
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    function close() {
      closed = true;
      destroyDiff?.();
      destroyDiff = null;
      backdrop.remove();
      document.removeEventListener("keydown", onKey);
    }

    const modal = el("div", { class: "modal modal-wide" }, [
      el("div", { class: "modal-head" }, [`快照 ${formatClock(rev.savedAt)}`]),
      el("div", { class: "modal-desc" }, [
        layout === "split"
          ? "左侧是该快照，右侧是当前编辑中的内容；只读。"
          : "红色行是快照中被删改的内容，下方是当前编辑中的内容；只读。",
      ]),
      diffHost,
      el("div", { class: "modal-foot" }, [
        el("a", {
          class: "btn btn-sm",
          href: `/v/${encodeURIComponent(slug)}/${encodeURIComponent(rev.key)}`,
        }, ["下载该版本"]),
        el("button", { class: "btn btn-primary btn-sm", onclick: () => close() }, ["关闭"]),
      ]),
    ]);
    backdrop.append(modal);
    backdrop.addEventListener("click", (event) => {
      if (event.target === backdrop) close();
    });
    document.addEventListener("keydown", onKey);
    document.body.append(backdrop);

    try {
      const { mountDiff } = await import("./revision-diff");
      // The dialog can be dismissed while that import is in flight; mounting
      // into a detached host would create editor views nothing ever destroys.
      if (closed) return;
      destroyDiff = mountDiff(diffHost, {
        original: content || "",
        current,
        kind,
        lang,
        theme: getResolvedTheme(),
        layout,
        wrap: wrapMode === "wrap",
      });
    } catch (error) {
      diffHost.replaceChildren(
        el("div", { class: "diff-fallback" }, ["无法渲染对比：" + (error as Error).message]),
      );
    }
  } catch (error) {
    toast("读取版本失败：" + (error as Error).message, "err");
  }
}

/* -------------------------------- shortcuts ------------------------------ */

document.addEventListener("keydown", (event) => {
  const mod = event.metaKey || event.ctrlKey;
  if (mod && event.key.toLowerCase() === "s") {
    event.preventDefault();
  if ((editor || binaryViewer) && !saveBtn?.disabled) void save();
  }
});

window.addEventListener("beforeunload", (event) => {
  if (hasUnsavedChanges()) {
    event.preventDefault();
    event.returnValue = "";
  }
});

/* --------------------------------- bootstrap ----------------------------- */

onThemeChange((resolved) => {
  editor?.setTheme(resolved);
});

// Crossing the phone breakpoint changes whether "分栏" is honoured and whether
// the drawer layout applies, so re-resolve both when it flips.
compactMq.addEventListener("change", () => {
  if (!compactMq.matches) closeNav();
  renderViewModeToggle();
  syncMdViewUi();
  syncNavToggle();
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && shellEl?.classList.contains("nav-open")) {
    closeNav();
    navToggleBtn?.focus();
  }
});

if (!getToken()) {
  renderGate();
} else {
  boot();
}
