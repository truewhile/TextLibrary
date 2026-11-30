import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import type { EditorState, Extension, Range } from "@codemirror/state";

/**
 * Indent guides anchored to the indentation the document actually uses.
 *
 * `@replit/codemirror-indentation-markers` derives a level as
 * `floor(columns / indentUnit)` and then paints at fixed multiples of that
 * unit. YAML only requires *consistent* indentation, not two-space
 * indentation: a block indented by three or four spaces collapses to a single
 * level, so every nested line lands on the same guide column and the deeper
 * guides never appear. Deriving the columns from the real indentation stack
 * instead keeps one guide per nesting level for any indent style.
 *
 * Colours are read from CSS custom properties, so a theme switch needs no
 * decoration rebuild and the diff panes inherit the same guides.
 */

/** Columns that need a guide on one line, measured from the text start. */
type LineGuides = { columns: number[] };

/** The block under the cursor, used to tint one column as "current". */
type ActiveBlock = { column: number; from: number; to: number };

/**
 * Visual width of the leading whitespace. Tabs follow the state's tab size so
 * a tab-indented shell file gets guides at the columns the browser paints.
 */
function leadingColumns(text: string, tabSize: number): number {
  let column = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === " " || char === "\u00a0") column += 1;
    else if (char === "\t") column += tabSize - (column % tabSize);
    else break;
  }
  return column;
}

/**
 * One entry per document line (1-based; index 0 is unused). Each line carries a
 * guide for every still-open indentation column, which is what keeps a parent's
 * guide drawn across all of its descendants rather than only on one line.
 */
function guideLayout(state: EditorState): (LineGuides | undefined)[] {
  const { doc } = state;
  const layout: (LineGuides | undefined)[] = new Array(doc.lines + 1);
  const stack: number[] = [];
  let previous: number[] = [];
  let blanks: number[] = [];

  for (let number = 1; number <= doc.lines; number++) {
    const text = doc.line(number).text;
    if (!text.trim()) {
      blanks.push(number);
      continue;
    }

    const indent = leadingColumns(text, state.tabSize);
    while (stack.length > 0 && stack[stack.length - 1] > indent) stack.pop();
    if (stack.length === 0 || stack[stack.length - 1] < indent) stack.push(indent);

    // Blank lines keep the guides their neighbours agree on, so a block's
    // guides stay visually continuous across gaps between entries.
    for (const blank of blanks) {
      layout[blank] = { columns: previous.filter((column) => column < indent) };
    }
    blanks = [];

    const columns = stack.filter((column) => column > 0);
    layout[number] = { columns };
    previous = columns;
  }

  for (const blank of blanks) layout[blank] = { columns: previous };
  return layout;
}

/** The run of lines sharing the cursor line's indentation column. */
function activeBlock(state: EditorState, layout: (LineGuides | undefined)[]): ActiveBlock | null {
  const line = state.doc.lineAt(state.selection.main.head);
  if (!line.text.trim()) return null;

  const indent = leadingColumns(line.text, state.tabSize);
  if (indent === 0) return null;
  if (!layout[line.number]?.columns.includes(indent)) return null;

  let from = line.number;
  while (from > 1 && layout[from - 1]?.columns.includes(indent)) from--;
  let to = line.number;
  while (to < state.doc.lines && layout[to + 1]?.columns.includes(indent)) to++;
  return { column: indent, from, to };
}

/**
 * Background layers for one line, one per open indent. Each column is the depth
 * where a block's own text starts, and its guide is painted half a character to
 * the left of that text — one guide per nesting level, always inside the
 * whitespace it guards. Painting at another level's column (the parent's, or a
 * fixed multiple) shifts the whole ladder sideways and the lines stop matching
 * the indent they belong to.
 *
 * `ch` is the monospace cell width: `column ch` lands exactly on the first
 * character of that column because the `::before` origin is aligned with the
 * text start. Half a cell keeps the 1px line off the glyph's ink.
 */
function guideStyle(columns: number[], activeColumn: number | null): string {
  return columns
    .map((column) => {
      const color = column === activeColumn ? "--indent-guide-active" : "--indent-guide";
      return `linear-gradient(var(${color}), var(${color})) ${column - 0.5}ch 0/1px 100% no-repeat`;
    })
    .join(",");
}

/** Must match CodeMirror's `.cm-line` padding-left (`0 2px 0 6px`). */
const LINE_PAD_LEFT = "6px";

const guideTheme = EditorView.baseTheme({
  ".cm-line": { position: "relative" },
  ".cm-indent-guides::before": {
    content: '""',
    position: "absolute",
    top: "0",
    left: LINE_PAD_LEFT,
    right: "0",
    bottom: "0",
    background: "var(--indent-guides)",
    pointerEvents: "none",
    // Behind the line's own background: guides only occupy whitespace, but a
    // negative layer guarantees a rounding pixel never crosses a glyph.
    zIndex: "-1",
  },
});

const guidePainter = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    private layout: (LineGuides | undefined)[];

    constructor(readonly view: EditorView) {
      this.layout = guideLayout(view.state);
      this.decorations = this.paint(view);
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.startState.tabSize !== update.state.tabSize) {
        this.layout = guideLayout(update.state);
      }
      if (update.docChanged || update.viewportChanged || update.selectionSet) {
        this.decorations = this.paint(update.view);
      }
    }

    private paint(view: EditorView): DecorationSet {
      const { state } = view;
      const active = activeBlock(state, this.layout);
      const ranges: Range<Decoration>[] = [];
      let painted = 0;

      for (const { from, to } of view.visibleRanges) {
        let position = from;
        while (position <= to) {
          const line = state.doc.lineAt(position);
          const columns = this.layout[line.number]?.columns ?? [];
          // Visible ranges can share a boundary line; paint each one once.
          if (line.number > painted && columns.length > 0) {
            const inBlock = active !== null && line.number >= active.from && line.number <= active.to;
            ranges.push(
              Decoration.line({
                class: "cm-indent-guides",
                attributes: {
                  style: `--indent-guides: ${guideStyle(columns, inBlock ? active.column : null)}`,
                },
              }).range(line.from),
            );
          }
          painted = line.number;
          position = line.to + 1;
        }
      }

      return ranges.length > 0 ? Decoration.set(ranges, true) : Decoration.none;
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

/** Indent guides for every nesting level, shared by every editor view. */
export const indentGuides: Extension = [guideTheme, guidePainter];
