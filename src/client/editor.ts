import { EditorState, Compartment, type Extension } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection, dropCursor, rectangularSelection, crosshairCursor, highlightSpecialChars, placeholder } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, indentOnInput, foldGutter, foldKeymap, StreamLanguage, type Language, type LanguageSupport } from "@codemirror/language";
import { searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { closeBrackets, closeBracketsKeymap, autocompletion, completionKeymap } from "@codemirror/autocomplete";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { yaml } from "@codemirror/lang-yaml";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { python } from "@codemirror/legacy-modes/mode/python";
import { powerShell } from "@codemirror/legacy-modes/mode/powershell";
import { oneDark } from "@codemirror/theme-one-dark";
import { indentGuides } from "./indent-guides";
import type { ItemKind } from "./api";
import type { ResolvedTheme } from "./theme";
import { syntaxHighlightingFor } from "./syntax-highlight";

const langCompartment = new Compartment();
const themeCompartment = new Compartment();
const wrapCompartment = new Compartment();

/**
 * Wrapping is a reader preference, not a document property, so it lives in its
 * own compartment: switching it must not disturb the language or theme state.
 * Turning it off leaves every line at its natural width, which is what makes the
 * editor overflow horizontally and become pannable with the bottom scrollbar.
 */
function wrapExtension(wrap: boolean): Extension {
  return wrap ? EditorView.lineWrapping : [];
}

/**
 * Every accepted spelling of a language, mapped to the single canonical key in
 * `languages`. Keeping the aliases in one table is what lets the editor, the
 * Markdown fenced-code highlighter and `LANG_EXT` on the worker agree.
 */
const LANG_ALIASES: Record<string, string> = {
  markdown: "markdown",
  md: "markdown",
  typescript: "typescript",
  ts: "typescript",
  javascript: "javascript",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  jsonc: "json",
  yaml: "yaml",
  yml: "yaml",
  shell: "shell",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  python: "python",
  py: "python",
  powershell: "powershell",
  ps1: "powershell",
  pwsh: "powershell",
};

/**
 * Languages are built once at module scope. `StreamLanguage.define` bakes a
 * parser per call, and the Markdown fence highlighter asks for a language on
 * every block parse — recreating them there would be both slow and cache-hostile.
 */
const languages: Record<string, Language> = {
  // Plain GFM without fence support, so Markdown-in-Markdown cannot recurse.
  markdown: markdownLanguage,
  typescript: javascript({ typescript: true }).language,
  javascript: javascript().language,
  json: json().language,
  // Lezer parser, not the legacy stream mode: only this distinguishes a quoted
  // key (`"name"`) from a quoted value (`"HK-OM"`), which the stream mode cannot.
  yaml: yaml().language,
  shell: StreamLanguage.define(shell),
  python: StreamLanguage.define(python),
  powershell: StreamLanguage.define(powerShell),
};

/**
 * The canonical language key for any accepted spelling, or `null` when the
 * string is not a language this app knows. Exported so features that dispatch
 * on language (formatting) honour the same aliases as the editor.
 */
export function canonicalLang(lang: string | null | undefined): string | null {
  if (!lang) return null;
  return LANG_ALIASES[lang.trim().toLowerCase()] ?? null;
}

function languageFor(lang: string): Language | null {
  const canonical = canonicalLang(lang);
  return canonical ? languages[canonical] ?? null : null;
}

let markdownSupportCache: LanguageSupport | null = null;

function markdownSupport(): LanguageSupport {
  return (markdownSupportCache ??= markdown({
    base: markdownLanguage,
    codeLanguages: (info) => languageFor(info),
  }));
}

function languageExtension(kind: ItemKind, lang: string): Extension {
  // Editing a Markdown entry uses the fence-aware support; `languages.markdown`
  // stays the plain grammar and is only ever handed to nested code blocks.
  if (canonicalLang(lang) === "markdown") return markdownSupport();
  return languageFor(lang) ?? (kind === "doc" ? markdownSupport() : []);
}

/**
 * Indentation guides, one column per nesting level, shared by every editor
 * view. The columns come from the document's own indentation stack rather than
 * from a fixed two-space unit: YAML accepts any consistent indent, and a
 * unit-divisible level collapses distinct levels onto one guide.
 *
 * The guides read their colours from `--indent-guide` / `--indent-guide-active`
 * in `style.css`, so the light and dark palettes follow the app theme without a
 * second style module per theme, and the diff panes pick up the same colours.
 * They paint behind the line via a `z-index: -1` pseudo-element; on the cursor's
 * line the active-block tint would cover them, so lifting the layer to `0`
 * keeps them visible. They only occupy whitespace, so no glyph is crossed.
 */
const indentGuidesExtension: Extension = [
  indentGuides,
  EditorView.theme({
    ".cm-line.cm-activeLine.cm-indent-guides::before": { zIndex: "0" },
  }),
];

export function editorThemeExtension(theme: ResolvedTheme): Extension {
  if (theme === "dark") {
    return [
      oneDark,
      EditorView.theme({
        "&": { backgroundColor: "transparent" },
        ".cm-content": { caretColor: "#7fa8ff" },
        ".cm-tooltip": { border: "1px solid #2f3746", backgroundColor: "#171b24" },
        ".cm-panels": { backgroundColor: "#171b24", color: "#e7eaf0" },
        ".cm-searchMatch": { backgroundColor: "rgba(77, 141, 255, 0.28)" },
        ".cm-selectionMatch": { backgroundColor: "rgba(77, 141, 255, 0.18)" },
      }),
      syntaxHighlightingFor("dark"),
      indentGuidesExtension,
    ];
  }
  return [
    EditorView.theme({
      "&": { backgroundColor: "transparent", color: "#1a2230" },
      ".cm-content": { caretColor: "#3b7aef" },
      ".cm-cursor, .cm-dropCursor": { borderLeftColor: "#3b7aef" },
      "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
        backgroundColor: "rgba(59, 122, 239, 0.22)",
      },
      ".cm-activeLine": { backgroundColor: "rgba(26, 34, 48, 0.05)" },
      ".cm-activeLineGutter": { backgroundColor: "rgba(26, 34, 48, 0.05)" },
      ".cm-gutters": { backgroundColor: "transparent", color: "#647084", border: "none" },
      ".cm-tooltip": { border: "1px solid #c8d0dc", backgroundColor: "#ffffff", color: "#1a2230" },
      ".cm-panels": { backgroundColor: "#e9edf4", color: "#1a2230" },
      ".cm-searchMatch": { backgroundColor: "rgba(59, 122, 239, 0.2)" },
      ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "rgba(59, 122, 239, 0.35)" },
      ".cm-selectionMatch": { backgroundColor: "rgba(59, 122, 239, 0.14)" },
    }),
    syntaxHighlightingFor("light"),
    indentGuidesExtension,
  ];
}

export type EditorHandle = {
  view: EditorView;
  getValue: () => string;
  setValue: (value: string) => void;
  setMode: (kind: ItemKind, lang: string) => void;
  setTheme: (theme: ResolvedTheme) => void;
  setWrap: (wrap: boolean) => void;
  focus: () => void;
  destroy: () => void;
};

export function createEditor(
  parent: HTMLElement,
  initial: {
    content: string;
    kind: ItemKind;
    lang: string;
    theme?: ResolvedTheme;
    wrap?: boolean;
  },
  onChange: () => void,
): EditorHandle {
  const theme = initial.theme ?? "dark";
  // 默认横滑：不开启 lineWrapping，超长行溢出到横向滚动条。
  const wrap = initial.wrap ?? false;
  const state = EditorState.create({
    doc: initial.content,
    extensions: [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      foldGutter(),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      indentOnInput(),
      bracketMatching(),
      closeBrackets(),
      autocompletion(),
      rectangularSelection(),
      crosshairCursor(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      placeholder("在这里写 Markdown 文档或脚本……"),
      keymap.of([
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...foldKeymap,
        ...completionKeymap,
        indentWithTab,
      ]),
      themeCompartment.of(editorThemeExtension(theme)),
      wrapCompartment.of(wrapExtension(wrap)),
      langCompartment.of(languageExtension(initial.kind, initial.lang)),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) onChange();
      }),
    ],
  });

  const view = new EditorView({ state, parent });

  return {
    view,
    getValue: () => view.state.doc.toString(),
    setValue: (value: string) => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: value },
      });
    },
    setMode: (kind, lang) => {
      view.dispatch({
        effects: langCompartment.reconfigure(languageExtension(kind, lang)),
      });
    },
    setTheme: (next) => {
      view.dispatch({
        effects: themeCompartment.reconfigure(editorThemeExtension(next)),
      });
    },
    setWrap: (next) => {
      view.dispatch({
        effects: wrapCompartment.reconfigure(wrapExtension(next)),
      });
      // Re-measuring keeps the scrollbar extent honest the moment the mode
      // flips; without it the gutter and horizontal scrollbar can lag a frame.
      view.requestMeasure();
    },
    focus: () => view.focus(),
    destroy: () => view.destroy(),
  };
}

/** Read-only extensions for one pane of the revision diff; keeps app theming. */
export function readOnlyExtensions(
  kind: ItemKind,
  lang: string,
  theme: ResolvedTheme,
  wrap = false,
): readonly Extension[] {
  return [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    EditorState.readOnly.of(true),
    EditorView.editable.of(false),
    wrapExtension(wrap),
    editorThemeExtension(theme),
    languageExtension(kind, lang),
  ];
}
