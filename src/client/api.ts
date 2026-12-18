export type ItemKind = "doc" | "script";

export type ItemMeta = {
  slug: string;
  title: string;
  kind: ItemKind;
  lang: string;
  group: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  size: number;
  etag: string;
  /** Number of /s/ share links pointing at this item; 0 means not shared. */
  shareCount: number;
  /** True for items stored as raw bytes (images, PDF, Office files, …). */
  binary?: boolean;
  /** Content type of a binary item. */
  mime?: string;
};

export type Item = ItemMeta & { content: string };

export type ShareSummary = {
  path: string;
  slug: string;
  filename: string;
  protected: boolean;
  createdAt: string;
  url: string;
};

export type Revision = {
  key: string;
  savedAt: string;
  title: string;
  size: number;
};

export class ApiError extends Error {
  status: number;
  etag?: string;

  constructor(message: string, status: number, etag?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.etag = etag;
  }
}

const TOKEN_KEY = "textlibrary.token";

export function getToken(): string {
  return localStorage.getItem(TOKEN_KEY) ?? "";
}

export function setToken(token: string): void {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${getToken()}`);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");

  const res = await fetch(path, { ...init, headers });
  const text = await res.text();
  let payload: unknown = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }

  if (!res.ok) {
    const body = payload as { error?: string; etag?: string } | null;
    throw new ApiError(body?.error ?? `请求失败 (${res.status})`, res.status, body?.etag);
  }
  return payload as T;
}

export const api = {
  ping: () => request<{ ok: boolean }>("/api/ping"),
  logout: () => request<{ ok: boolean }>("/api/logout", { method: "POST" }),
  list: () =>
    request<{
      items: ItemMeta[];
      truncated: boolean;
      limit: number;
      maxBody: number;
      groupOrder: string[];
    }>("/api/items"),
  get: (slug: string) => request<Item>(`/api/items/${encodeURIComponent(slug)}`),
  save: (
    slug: string,
    body: {
      content: string;
      title: string;
      kind: ItemKind;
      lang: string;
      group?: string;
      tags?: string[];
      etag?: string;
    },
  ) =>
    request<ItemMeta>(`/api/items/${encodeURIComponent(slug)}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  /** Raw (binary) upload: body is the file itself, metadata rides in the query string. */
  saveRaw: (
    slug: string,
    body: Blob,
    meta: { title: string; group?: string; tags?: string[]; etag?: string },
  ) => {
    const query = new URLSearchParams();
    query.set("title", meta.title);
    // Always send group/tags so an explicit empty value clears the old one.
    query.set("group", meta.group ?? "");
    query.set("tags", (meta.tags ?? []).join(","));
    if (meta.etag) query.set("etag", meta.etag);
    return request<ItemMeta>(`/api/raw/${encodeURIComponent(slug)}?${query}`, {
      method: "PUT",
      body,
      headers: { "content-type": body.type || "application/octet-stream" },
    });
  },
  /** Metadata-only update (group / tags / title) for existing items. */
  updateMeta: (
    slug: string,
    body: { title?: string; group?: string; tags?: string[]; etag?: string },
  ) =>
    request<ItemMeta>(`/api/items/${encodeURIComponent(slug)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  remove: (slug: string) =>
    request<{ ok: boolean }>(`/api/items/${encodeURIComponent(slug)}`, { method: "DELETE" }),
  revisions: (slug: string) =>
    request<{ revisions: Revision[] }>(`/api/items/${encodeURIComponent(slug)}/revisions`),
  revision: (slug: string, key: string) =>
    request<{ key: string; content: string }>(
      `/api/items/${encodeURIComponent(slug)}/revisions/${encodeURIComponent(key)}`,
    ),
  restore: (slug: string, key: string) =>
    request<{ ok: boolean }>(
      `/api/items/${encodeURIComponent(slug)}/revisions/${encodeURIComponent(key)}/restore`,
      { method: "POST" },
    ),
  renameGroup: (from: string, to: string) =>
    request<{ ok: boolean; moved: number }>("/api/groups/rename", {
      method: "POST",
      body: JSON.stringify({ from, to }),
    }),
  setGroupOrder: (paths: string[]) =>
    request<{ ok: boolean; paths: string[] }>("/api/groups/order", {
      method: "PUT",
      body: JSON.stringify({ paths }),
    }),
  shareGroup: (body: { group: string; password: string }) =>
    request<{
      ok: boolean;
      created: number;
      createdPaths: string[];
      shares: ShareSummary[];
    }>("/api/groups/share", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  shares: (slug?: string) =>
    request<{ shares: ShareSummary[] }>(
      slug ? `/api/shares?slug=${encodeURIComponent(slug)}` : "/api/shares",
    ),
  createShare: (body: { slug: string; path: string; filename: string; password: string }) =>
    request<ShareSummary & { password: string }>("/api/shares", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  removeShare: (path: string) =>
    request<{ ok: boolean; deleted: string }>(`/api/shares/${encodeURIComponent(path)}`, {
      method: "DELETE",
    }),
};
