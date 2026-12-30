import { marked } from "marked";
import DOMPurify from "dompurify";
import { copyText } from "./ui";

marked.setOptions({
  gfm: true,
  breaks: false,
});

/** Render Markdown to sanitized HTML for the in-app preview pane. */
export function renderMarkdown(source: string): string {
  const raw = marked.parse(source || "", { async: false }) as string;
  return DOMPurify.sanitize(raw, {
    USE_PROFILES: { html: true },
  });
}

const COPY_ICON =
  '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">' +
  '<path fill="currentColor" d="M5.5 2A1.5 1.5 0 0 0 4 3.5v7A1.5 1.5 0 0 0 5.5 12h5.75a.75.75 0 0 0 0-1.5H5.5a.5.5 0 0 1-.5-.5v-7a.5.5 0 0 1 .5-.5H11a.5.5 0 0 1 .5.5V5a.75.75 0 0 0 1.5 0V3.5A1.5 1.5 0 0 0 11 2H5.5Z"/>' +
  '<path fill="currentColor" d="M8.5 6A1.5 1.5 0 0 0 7 7.5v5A1.5 1.5 0 0 0 8.5 14h5A1.5 1.5 0 0 0 15 12.5v-5A1.5 1.5 0 0 0 13.5 6h-5Zm0 1.5h5a.5.5 0 0 1 .5.5v5a.5.5 0 0 1-.5.5h-5a.5.5 0 0 1-.5-.5v-5a.5.5 0 0 1 .5-.5Z"/>' +
  "</svg>";

const CHECK_ICON =
  '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">' +
  '<path fill="currentColor" d="M6.7 11.3 3.4 8l1.1-1.1 2.2 2.2 4.8-4.8L12.6 5.4 6.7 11.3Z"/>' +
  "</svg>";

function createCopyButton(className: string, label: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.title = label;
  button.setAttribute("aria-label", label);
  button.innerHTML = COPY_ICON;
  return button;
}

async function copyWithFeedback(button: HTMLButtonElement, text: string): Promise<void> {
  const label = button.getAttribute("aria-label") ?? "复制";
  const ok = await copyText(text);
  if (!ok) {
    button.title = "复制失败";
    return;
  }
  button.classList.add("is-copied");
  button.innerHTML = CHECK_ICON;
  button.title = "已复制";
  window.setTimeout(() => {
    if (!button.isConnected) return;
    button.classList.remove("is-copied");
    button.innerHTML = COPY_ICON;
    button.title = label;
  }, 1400);
}

/**
 * Give every non-blank line its own copy button. Each line keeps its trailing
 * newline and the buttons hold no text, so `code.textContent` stays identical
 * to the source and whole-block copy is unaffected.
 */
function splitCodeLines(code: HTMLElement): void {
  const lines = (code.textContent ?? "").split(/(?<=\n)/);
  const fragment = document.createDocumentFragment();

  lines.forEach((line, index) => {
    const row = document.createElement("span");
    row.className = "md-code-line";

    if (line.trim()) {
      row.append(createCopyButton("md-line-copy", `复制第 ${index + 1} 行`));
    } else {
      // Same footprint as a button, so blank lines stay aligned with the rest.
      const spacer = document.createElement("span");
      spacer.className = "md-line-spacer";
      row.append(spacer);
    }

    row.append(line);
    fragment.append(row);
  });

  code.classList.add("md-code-lines");
  code.replaceChildren(fragment);
}

/**
 * IDEA-style copy controls: a quiet icon in the top-left of each fenced code
 * block copies everything, and one in front of each line copies just that line.
 * Wired after sanitize so the buttons are never stripped by DOMPurify.
 */
export function enhanceMarkdownCodeBlocks(root: HTMLElement): void {
  for (const pre of root.querySelectorAll("pre")) {
    if (pre.querySelector(":scope > .md-code-copy")) continue;
    pre.classList.add("md-code-block");

    const code = pre.querySelector("code");
    // Hand-written HTML inside a <pre> may carry markup that splitting would drop.
    if (code && code.childElementCount === 0) splitCodeLines(code);

    const button = createCopyButton("md-code-copy", "复制代码");
    pre.prepend(button);

    // One delegated listener per block, however many lines it has.
    pre.addEventListener("click", (event) => {
      const target = (event.target as Element).closest<HTMLButtonElement>(".md-code-copy, .md-line-copy");
      if (!target) return;
      event.preventDefault();
      event.stopPropagation();

      const text =
        target === button
          ? (code?.textContent ?? pre.textContent ?? "")
          : (target.parentElement?.textContent ?? "").replace(/\r?\n$/, "");
      void copyWithFeedback(target, text);
    });
  }
}

export type MdViewMode = "edit" | "preview" | "split";

export const MD_VIEW_MODES: { id: MdViewMode; label: string; title: string }[] = [
  { id: "edit", label: "编辑", title: "仅编辑" },
  { id: "split", label: "分栏", title: "左编辑右预览" },
  { id: "preview", label: "预览", title: "仅预览" },
];

export function isMarkdownLang(lang: string | null | undefined): boolean {
  const value = (lang ?? "").toLowerCase();
  return value === "markdown" || value === "md";
}
