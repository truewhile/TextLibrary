import { api, getToken, type ItemMeta } from "./api";
import { el, toast } from "./ui";

export const WORD_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const EXCEL_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

type BinaryKind = "image" | "pdf" | "word" | "excel" | "other";

export function binaryKind(mime?: string): BinaryKind {
  if (!mime) return "other";
  if (mime.startsWith("image/")) return "image";
  if (mime === "application/pdf") return "pdf";
  if (mime === WORD_MIME) return "word";
  if (mime === EXCEL_MIME) return "excel";
  return "other";
}

export function binaryKindLabel(mime?: string): string {
  const labels: Record<BinaryKind, string> = {
    image: "图片",
    pdf: "PDF",
    word: "Word",
    excel: "Excel",
    other: "文件",
  };
  return labels[binaryKind(mime)];
}

function inlineUrl(item: ItemMeta): string {
  return `/d/${encodeURIComponent(item.slug)}?inline=1&t=${encodeURIComponent(item.etag ?? "")}`;
}

async function loadBytes(item: ItemMeta): Promise<ArrayBuffer> {
  const res = await fetch(inlineUrl(item), {
    headers: { authorization: `Bearer ${getToken()}` },
  });
  if (!res.ok) throw new Error((await res.text()).slice(0, 200) || `加载失败 (${res.status})`);
  return res.arrayBuffer();
}

export type BinarySaveMeta = {
  title: string;
  group: string;
  tags: string[];
};

export type BinaryViewerHandle = {
  /** Tears the viewer down (SuperDoc / Univer instances are disposed). */
  dispose: () => void;
  /** Uploads the edited document with the current taxonomy; Word / Excel only. */
  save?: (meta: BinarySaveMeta) => Promise<boolean>;
};

export type BinaryMount = {
  host: HTMLElement;
  item: ItemMeta;
  onSaved: (meta: ItemMeta) => void;
  /** Called when the user edits the document and the change is not saved yet. */
  onDirty?: () => void;
  /** Called once the viewer is ready (and `handle.save` is available for editable kinds). */
  onReady?: () => void;
};

type MountContext = {
  alive: () => boolean;
  disposers: Array<() => void>;
  handle: BinaryViewerHandle;
  onDirty?: () => void;
  onReady?: () => void;
};

/**
 * Renders a binary item inside the editor host: images and PDFs go straight to
 * the browser's own viewer; docx uses SuperDoc and xlsx uses Univer.
 */
export function mountBinaryViewer({ host, item, onSaved, onDirty, onReady }: BinaryMount): BinaryViewerHandle {
  let alive = true;
  const disposers: Array<() => void> = [];
  const dispose = () => {
    if (!alive) return;
    alive = false;
    for (const fn of disposers.splice(0)) {
      try {
        fn();
      } catch {
        /* ignore teardown errors */
      }
    }
  };
  const handle: BinaryViewerHandle = { dispose };
  const ctx: MountContext = { alive: () => alive, disposers, handle, onDirty, onReady };

  const kind = binaryKind(item.mime);
  const root = el("div", { class: "binary-view" });
  const stage = el("div", { class: `binary-stage kind-${kind}` });
  root.append(stage);
  host.replaceChildren(root);

  if (kind === "image") {
    const img = el("img", { class: "binary-image", src: inlineUrl(item), alt: item.title });
    img.addEventListener("error", () => {
      if (!alive) return;
      stage.replaceChildren(el("div", { class: "binary-empty" }, ["图片加载失败，可尝试用顶部「下载」按钮获取。"]));
    });
    stage.append(img);
  } else if (kind === "pdf") {
    stage.append(el("iframe", { class: "binary-pdf", src: inlineUrl(item), title: item.title }));
  } else if (kind === "word") {
    void mountWord(stage, item, onSaved, ctx);
  } else if (kind === "excel") {
    void mountExcel(stage, item, onSaved, ctx);
  } else {
    stage.append(
      el("div", { class: "binary-empty" }, [
        el("div", {}, [`${item.title}（${item.mime || "未知类型"}）`]),
        el("div", {}, ["该文件类型暂不支持在线预览，请用顶部「下载」按钮获取。"]),
      ]),
    );
  }

  return handle;
}

/* ---------------------------------- Word ---------------------------------- */

async function mountWord(
  stage: HTMLElement,
  item: ItemMeta,
  onSaved: (meta: ItemMeta) => void,
  ctx: MountContext,
) {
  const { alive, disposers, handle, onDirty, onReady } = ctx;
  stage.replaceChildren(el("div", { class: "binary-loading" }, ["正在加载 Word 文档…"]));
  try {
    const [superdocMod, , bytes] = await Promise.all([
      import("superdoc"),
      import("superdoc/style.css"),
      loadBytes(item),
    ]);
    if (!alive()) return;

    const { SuperDoc } = superdocMod;
    const toolbarHost = el("div", { class: "superdoc-toolbar" });
    const editorHost = el("div", { class: "superdoc-editor" });
    stage.replaceChildren(toolbarHost, editorHost);

    const instance = new SuperDoc({
      selector: editorHost,
      document: new Blob([bytes], { type: WORD_MIME }),
      documentMode: "editing",
      contained: true,
      user: { name: "TextLibrary", email: "textlibrary@local" },
      ui: { toolbar: { container: toolbarHost } },
      onReady: ({ superdoc: readyDoc }) => {
        if (!alive()) return;
        readyDoc.on("editor-update", (event) => {
          if (!alive() || event.isRemote) return;
          onDirty?.();
        });
        onReady?.();
      },
    });
    disposers.push(() => {
      try {
        instance.destroy();
      } catch {
        /* ignore */
      }
    });

    handle.save = async (input) => {
      try {
        const blob = await instance.export({ exportType: ["docx"], triggerDownload: false });
        const meta = await api.saveRaw(item.slug, new Blob([blob], { type: WORD_MIME }), {
          title: input.title,
          group: input.group,
          tags: input.tags,
          etag: item.etag,
        });
        item.etag = meta.etag;
        item.size = meta.size;
        onSaved(meta);
        toast("Word 文档已保存", "ok");
        return true;
      } catch (error) {
        toast("保存失败：" + (error as Error).message, "err");
        return false;
      }
    };
  } catch (error) {
    if (!alive()) return;
    stage.replaceChildren(
      el("div", { class: "binary-error" }, ["Word 预览失败：" + (error as Error).message]),
    );
  }
}

/* ---------------------------------- Excel --------------------------------- */

type LooseRecord = Record<string, any>;

function parseCellToUniver(cell: any): LooseRecord | null {
  if (!cell) return null;
  const rawFormula = typeof cell.f === "string" && cell.f.trim() ? cell.f.trim() : "";
  const formula = rawFormula ? (rawFormula.startsWith("=") ? rawFormula : `=${rawFormula}`) : undefined;
  const value = cell.v;
  if (value === undefined || value === null) {
    return formula ? { f: formula } : null;
  }
  if (typeof value === "number") {
    return formula ? { f: formula, v: value, t: 2 } : { v: value, t: 2 };
  }
  if (typeof value === "boolean") {
    return formula ? { f: formula, v: value, t: 3 } : { v: value, t: 3 };
  }
  const text = typeof value === "string" ? value : String(value);
  return formula ? { f: formula, v: text, t: 1 } : { v: text, t: 1 };
}

function columnWidthPx(col: any): number | undefined {
  if (!col) return undefined;
  if (typeof col.wpx === "number" && col.wpx > 0) return col.wpx;
  if (typeof col.wch === "number" && col.wch > 0) return Math.max(48, Math.round(col.wch * 8));
  if (typeof col.width === "number" && col.width > 0) return Math.max(48, Math.round(col.width * 7));
  return undefined;
}

function xlsxToUniverSnapshot(XLSX: any, bytes: ArrayBuffer, name: string, locale: string): LooseRecord {
  const workbook = XLSX.read(bytes, { type: "array", cellFormula: true });
  const sheetOrder: string[] = [];
  const sheets: Record<string, LooseRecord> = {};

  workbook.SheetNames.forEach((sheetName: string, index: number) => {
    const ws = workbook.Sheets[sheetName] ?? {};
    const sheetId = `sheet-${index + 1}`;
    sheetOrder.push(sheetId);

    const cellData: Record<number, Record<number, LooseRecord>> = {};
    const mergeData: Array<{ startRow: number; startColumn: number; endRow: number; endColumn: number }> = [];
    const columnData: Record<number, { w: number }> = {};
    const rowData: Record<number, { h: number }> = {};
    let maxRow = -1;
    let maxCol = -1;

    for (const key of Object.keys(ws)) {
      if (key.startsWith("!")) continue;
      const parsed = parseCellToUniver(ws[key]);
      if (!parsed) continue;
      const { r, c } = XLSX.utils.decode_cell(key);
      if (!cellData[r]) cellData[r] = {};
      cellData[r][c] = parsed;
      if (r > maxRow) maxRow = r;
      if (c > maxCol) maxCol = c;
    }

    if (Array.isArray(ws["!merges"])) {
      for (const m of ws["!merges"]) {
        mergeData.push({
          startRow: m.s.r,
          startColumn: m.s.c,
          endRow: m.e.r,
          endColumn: m.e.c,
        });
      }
    }
    if (Array.isArray(ws["!cols"])) {
      ws["!cols"].forEach((col: any, i: number) => {
        const w = columnWidthPx(col);
        if (w) columnData[i] = { w };
      });
    }
    if (Array.isArray(ws["!rows"])) {
      ws["!rows"].forEach((row: any, i: number) => {
        if (row && typeof row.hpx === "number" && row.hpx > 0) rowData[i] = { h: row.hpx };
      });
    }

    sheets[sheetId] = {
      id: sheetId,
      name: sheetName,
      tabColor: "",
      hidden: 0,
      freeze: { xSplit: 0, ySplit: 0, startRow: -1, startColumn: -1 },
      rowCount: Math.max(maxRow + 1, 100),
      columnCount: Math.max(maxCol + 1, 26),
      zoomRatio: 1,
      scrollTop: 0,
      scrollLeft: 0,
      defaultColumnWidth: 88,
      defaultRowHeight: 24,
      mergeData,
      cellData,
      rowData,
      columnData,
      rowHeader: { width: 46 },
      columnHeader: { height: 24 },
      showGridlines: 1,
      rightToLeft: 0,
    };
  });

  return {
    id: "workbook-1",
    name,
    appVersion: "0.0.0",
    locale,
    styles: {},
    sheetOrder,
    sheets,
  };
}

function cellText(value: any): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    if (typeof value.text === "string") return value.text;
    const stream = value?.body?.dataStream;
    if (typeof stream === "string") return stream.replace(/\r?\n$/, "").replace(/\r/g, "\n");
    return JSON.stringify(value);
  }
  return String(value);
}

function univerSnapshotToXlsx(XLSX: any, snapshot: any): ArrayBuffer {
  const book = XLSX.utils.book_new();
  const sheets = snapshot?.sheets ?? {};
  const order: string[] =
    Array.isArray(snapshot?.sheetOrder) && snapshot.sheetOrder.length
      ? snapshot.sheetOrder
      : Object.keys(sheets);

  for (const sheetId of order) {
    const sheet = sheets[sheetId];
    if (!sheet) continue;
    const ws: Record<string, any> = {};
    let minRow = Infinity;
    let minCol = Infinity;
    let maxRow = -1;
    let maxCol = -1;

    const cellData = sheet.cellData ?? {};
    for (const rowKey of Object.keys(cellData)) {
      const row = cellData[rowKey];
      if (!row) continue;
      const r = Number(rowKey);
      for (const colKey of Object.keys(row)) {
        const cell = row[colKey];
        if (!cell) continue;
        const c = Number(colKey);
        const addr = XLSX.utils.encode_cell({ r, c });
        const rawFormula = typeof cell.f === "string" && cell.f.trim() ? cell.f.trim() : "";
        const formula = rawFormula ? (rawFormula.startsWith("=") ? rawFormula.slice(1) : rawFormula) : undefined;
        const value = cell.v;
        const out: Record<string, any> = {};
        if (formula) out.f = formula;
        if (typeof value === "number") {
          out.t = "n";
          out.v = value;
        } else if (typeof value === "boolean") {
          out.t = "b";
          out.v = value;
        } else if (typeof value === "string") {
          out.t = "s";
          out.v = value;
        } else if (value !== undefined && value !== null) {
          out.t = "s";
          out.v = cellText(value);
        } else if (formula) {
          out.t = "s";
          out.v = "";
        } else {
          continue;
        }
        ws[addr] = out;
        if (r < minRow) minRow = r;
        if (c < minCol) minCol = c;
        if (r > maxRow) maxRow = r;
        if (c > maxCol) maxCol = c;
      }
    }

    if (maxRow >= 0) {
      ws["!ref"] = XLSX.utils.encode_range({ s: { r: minRow, c: minCol }, e: { r: maxRow, c: maxCol } });
    }
    if (Array.isArray(sheet.mergeData) && sheet.mergeData.length) {
      ws["!merges"] = sheet.mergeData.map((m: any) => ({
        s: { r: m.startRow, c: m.startColumn },
        e: { r: m.endRow, c: m.endColumn },
      }));
    }
    const cols: any[] = [];
    const columnData = sheet.columnData ?? {};
    for (const key of Object.keys(columnData)) {
      const w = columnData[key]?.w;
      if (typeof w === "number" && w > 0) cols[Number(key)] = { wpx: w };
    }
    if (cols.length) ws["!cols"] = cols;
    const rows: any[] = [];
    const rowData = sheet.rowData ?? {};
    for (const key of Object.keys(rowData)) {
      const h = rowData[key]?.h;
      if (typeof h === "number" && h > 0) rows[Number(key)] = { hpx: h };
    }
    if (rows.length) ws["!rows"] = rows;
    XLSX.utils.book_append_sheet(book, ws, sheet.name || sheetId);
  }

  return XLSX.write(book, { bookType: "xlsx", type: "array" }) as ArrayBuffer;
}

async function mountExcel(
  stage: HTMLElement,
  item: ItemMeta,
  onSaved: (meta: ItemMeta) => void,
  ctx: MountContext,
) {
  const { alive, disposers, handle, onDirty, onReady } = ctx;
  stage.replaceChildren(el("div", { class: "binary-loading" }, ["正在加载 Excel 表格…"]));
  try {
    const [presetsMod, presetMod, localeMod, XLSX, bytes] = await Promise.all([
      import("@univerjs/presets"),
      import("@univerjs/preset-sheets-core"),
      import("@univerjs/preset-sheets-core/locales/zh-CN"),
      import("xlsx"),
      loadBytes(item),
      import("@univerjs/preset-sheets-core/lib/index.css"),
    ]);
    if (!alive()) return;

    const locale = presetsMod.LocaleType.ZH_CN;
    const zhCN = (localeMod as any).default ?? localeMod;
    const snapshot = xlsxToUniverSnapshot(XLSX, bytes, item.title, locale);

    const sheetHost = el("div", { class: "univer-host" });
    stage.replaceChildren(sheetHost);

    const { univer, univerAPI } = presetsMod.createUniver({
      locale,
      locales: { [locale]: zhCN },
      presets: [presetMod.UniverSheetsCorePreset({ container: sheetHost })],
    });
    disposers.push(() => {
      try {
        univer.dispose();
      } catch {
        /* ignore */
      }
    });

    const fWorkbook = univerAPI.createWorkbook(snapshot);
    // Only MUTATION commands change what save() would persist; OPERATION covers
    // scroll / selection / active-sheet changes and must not flag the file dirty.
    const subscription = fWorkbook.onCommandExecuted((command) => {
      if (!alive()) return;
      if (command?.type === presetsMod.CommandType.MUTATION) onDirty?.();
    });
    disposers.push(() => {
      try {
        subscription?.dispose?.();
      } catch {
        /* ignore */
      }
    });

    handle.save = async (input) => {
      try {
        const snap = fWorkbook.save();
        const out = univerSnapshotToXlsx(XLSX, snap);
        const meta = await api.saveRaw(item.slug, new Blob([out], { type: EXCEL_MIME }), {
          title: input.title,
          group: input.group,
          tags: input.tags,
          etag: item.etag,
        });
        item.etag = meta.etag;
        item.size = meta.size;
        onSaved(meta);
        toast("Excel 已保存", "ok");
        return true;
      } catch (error) {
        toast("保存失败：" + (error as Error).message, "err");
        return false;
      }
    };
    onReady?.();
  } catch (error) {
    if (!alive()) return;
    stage.replaceChildren(
      el("div", { class: "binary-error" }, ["Excel 解析失败：" + (error as Error).message]),
    );
  }
}
