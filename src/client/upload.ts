import {
  MAX_GROUP_DEPTH,
  MAX_GROUP_SEGMENT,
  normalizeGroup,
} from "../shared/taxonomy";
import type { ItemKind } from "./api";

/** Default body cap mirrors the Worker default so oversized files fail locally. */
export const DEFAULT_MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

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

export type UploadPlan = {
  file: File;
  slug: string;
  title: string;
  kind: ItemKind;
  lang: string;
  group: string;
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

/** Same slug rules as the editor title→slug path, kept local so upload stays independent. */
export function slugifyName(name: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[\\/:*?"<>|%\s]+/g, "-")
    .replace(/[^\p{L}\p{N}._-]/gu, "")
    .replace(/-{2,}/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 64);
  return /^[\p{L}\p{N}]/u.test(cleaned) ? cleaned : "";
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

export function inferKindLang(filename: string): { kind: ItemKind; lang: string } | null {
  const meta = EXT_META[extOf(filename)];
  return meta ?? null;
}

function shouldSkipFile(file: File): string | null {
  const name = baseName(file.name);
  const lower = name.toLowerCase();
  if (!name || name === "." || name === "..") return "无效文件名";
  if (lower.startsWith(".")) return "跳过隐藏文件";
  if (SKIP_NAMES.has(lower)) return "跳过系统文件";
  if (file.size <= 0) return "空文件";
  if (file.size > DEFAULT_MAX_UPLOAD_BYTES) {
    return `超过 ${Math.round(DEFAULT_MAX_UPLOAD_BYTES / (1024 * 1024))} MiB 限制`;
  }
  if (!inferKindLang(name)) return "暂不支持该类型";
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
export function planUploads(files: Iterable<File>, existingSlugs: Iterable<string>): PlannedUploads {
  const used = new Set(existingSlugs);
  const plans: UploadPlan[] = [];
  const skipped: UploadSkip[] = [];

  for (const file of files) {
    const relative = (file.webkitRelativePath || file.name).replace(/\\/g, "/");
    const display = relative || file.name;
    const skip = shouldSkipFile(file);
    if (skip) {
      skipped.push({ name: display, reason: skip });
      continue;
    }

    const filename = baseName(relative);
    const inferred = inferKindLang(filename)!;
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
