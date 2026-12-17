import {
  MAX_GROUP_DEPTH,
  MAX_GROUP_SEGMENT,
  normalizeGroup,
} from "../shared/taxonomy";
import type { ItemKind } from "./api";

/** Default body cap mirrors the Worker default; the live value comes from /api/items. */
export const DEFAULT_MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/** Only OS junk is skipped now: every other file is accepted as long as it fits the body cap. */
const SKIP_NAMES = new Set([
  ".ds_store",
  "thumbs.db",
  "desktop.ini",
  ".gitkeep",
]);

const EXT_META: Record<string, { kind: ItemKind; lang: string }> = {
  md: { kind: "doc", lang: "markdown" },
  markdown: { kind: "doc", lang: "markdown" },
  txt: { kind: "doc", lang: "text" },
  json: { kind: "doc", lang: "json" },
  yml: { kind: "doc", lang: "yaml" },
  yaml: { kind: "doc", lang: "yaml" },
  js: { kind: "script", lang: "javascript" },
  mjs: { kind: "script", lang: "javascript" },
  cjs: { kind: "script", lang: "javascript" },
  ts: { kind: "script", lang: "typescript" },
  sh: { kind: "script", lang: "shell" },
  bash: { kind: "script", lang: "shell" },
  py: { kind: "script", lang: "python" },
  ps1: { kind: "script", lang: "powershell" },
};

/** Anything without a known extension is stored as plain text and opens in text mode. */
const FALLBACK_META: { kind: ItemKind; lang: string } = { kind: "doc", lang: "text" };

/**
 * Extensions stored as raw bytes instead of text. Unknown types still take the
 * text path first, which falls back to a raw upload when the bytes look binary.
 */
export const BINARY_EXT_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  doc: "application/msword",
  xls: "application/vnd.ms-excel",
  zip: "application/zip",
  gz: "application/gzip",
};

export function binaryMimeFor(filename: string): string | null {
  return BINARY_EXT_MIME[extOf(filename)] ?? null;
}

export type UploadPlan = {
  file: File;
  slug: string;
  title: string;
  kind: ItemKind;
  lang: string;
  group: string;
  binary: boolean;
  mime: string;
};

export type UploadSkip = {
  name: string;
  reason: string;
};

export type PlannedUploads = {
  plans: UploadPlan[];
  skipped: UploadSkip[];
};

function extOf(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx > 0 ? name.slice(idx + 1).toLowerCase() : "";
}

function baseName(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] || path;
}

/**
 * Same slug rules as the editor title→slug path, kept local so upload stays
 * independent. Leading dots are kept so `.env` / `.npmrc` style files keep
 * their name instead of turning into `env`.
 */
export function slugifyName(name: string): string {
  const cleaned = name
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

function sanitizeSegment(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[\\/:*?"<>|%\s]+/g, "-")
    .replace(/[^\p{L}\p{N}._-]/gu, "")
    .replace(/-{2,}/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, MAX_GROUP_SEGMENT);
  return /^[\p{L}\p{N}]/u.test(cleaned) ? cleaned : "";
}

/**
 * Folder uploads expose `webkitRelativePath` like `root/ops/deploy/run.sh`.
 * Parent directories become the group path (capped at MAX_GROUP_DEPTH).
 */
export function groupFromRelativePath(relativePath: string): string {
  const parts = relativePath.replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.length <= 1) return "";
  const dirs = parts.slice(0, -1).map(sanitizeSegment).filter(Boolean);
  if (!dirs.length) return "";
  const clipped = dirs.slice(0, MAX_GROUP_DEPTH).join("/");
  const parsed = normalizeGroup(clipped);
  return parsed.ok ? parsed.value : "";
}

export function inferKindLang(filename: string): { kind: ItemKind; lang: string } {
  return EXT_META[extOf(filename)] ?? FALLBACK_META;
}

function formatLimit(bytes: number): string {
  if (bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)} MiB`;
  if (bytes % 1024 === 0) return `${bytes / 1024} KiB`;
  return `${bytes} 字节`;
}

function shouldSkipFile(file: File, maxBytes: number): string | null {
  const name = baseName(file.name);
  const lower = name.toLowerCase();
  if (!name || name === "." || name === "..") return "无效文件名";
  if (SKIP_NAMES.has(lower)) return "跳过系统文件";
  if (file.size > maxBytes) return `超过 ${formatLimit(maxBytes)} 限制`;
  return null;
}

function allocateSlug(preferred: string, used: Set<string>): string {
  const base = preferred || `file-${Date.now().toString(36)}`;
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  for (let i = 2; i < 10_000; i++) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, Math.max(1, 64 - suffix.length))}${suffix}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  const fallback = `file-${Date.now().toString(36)}`;
  used.add(fallback);
  return fallback;
}

/**
 * Turn a FileList into create-ready plans. Folder picks carry a relative path
 * so each file lands under the matching group tree; loose files stay ungrouped.
 */
export function planUploads(
  files: Iterable<File>,
  existingSlugs: Iterable<string>,
  maxBytes: number = DEFAULT_MAX_UPLOAD_BYTES,
): PlannedUploads {
  const used = new Set(existingSlugs);
  const plans: UploadPlan[] = [];
  const skipped: UploadSkip[] = [];

  for (const file of files) {
    const relative = (file.webkitRelativePath || file.name).replace(/\\/g, "/");
    const display = relative || file.name;
    const skip = shouldSkipFile(file, maxBytes);
    if (skip) {
      skipped.push({ name: display, reason: skip });
      continue;
    }

    const filename = baseName(relative);
    const binaryMime = binaryMimeFor(filename);
    const inferred = binaryMime
      ? { kind: "doc" as ItemKind, lang: "binary" }
      : inferKindLang(filename);
    const title = filename.replace(/\.[^.]+$/, "") || filename;
    const group = groupFromRelativePath(relative);
    const slug = allocateSlug(slugifyName(filename) || slugifyName(title), used);

    plans.push({
      file,
      slug,
      title: title.slice(0, 200) || slug,
      kind: inferred.kind,
      lang: inferred.lang,
      group,
      binary: Boolean(binaryMime),
      mime: binaryMime ?? "",
    });
  }

  return { plans, skipped };
}

/** Reject likely-binary buffers before they hit the text API. */
export function looksBinary(text: string): boolean {
  const sample = text.slice(0, 8000);
  if (sample.includes("\u0000")) return true;
  let suspicious = 0;
  for (let i = 0; i < sample.length; i++) {
    const code = sample.charCodeAt(i);
    if (code < 8 || (code >= 14 && code < 32 && code !== 27)) suspicious++;
  }
  return sample.length > 0 && suspicious / sample.length > 0.1;
}
