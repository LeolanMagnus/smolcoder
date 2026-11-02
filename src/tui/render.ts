// Full-screen transcript model for the interactive TUI: the conversation is a
// retained list of blocks (user text, streamed reply, tool calls, the plan,
// status lines). Each block renders itself to width-bounded rows, cached until
// its content or the terminal width changes. The screen is composed from the
// visible slice of those rows plus the bottom input frame, and painted with a
// line diff so a repaint on every streamed token never flickers.

import { ansi, ANSI_RESET, paletteOf, ThemeMode } from "../theme";
import { DiffLine } from "../tools/diff";
import { c, fmtDuration, useColor } from "../util";
import { StreamHighlighter } from "./highlight";

const ACCENT = "\x1b[36m";
const RESET = "\x1b[0m";

export type Tone = "status" | "warn" | "error";

export interface ToolInfo {
  /** One-line result summary: the first line plus a "(+N lines)" tail. */
  summary: string;
  took: string;
  err: boolean;
  warn?: boolean;
  /** Full result body (bounded) shown when the block is expanded. */
  body?: string;
  /** File-edit diff derived from the tool arguments. */
  diff?: DiffLine[];
  adds?: number;
  dels?: number;
}

export type Block =
  | { kind: "line"; text: string; tone: Tone }
  | { kind: "user"; text: string }
  | { kind: "content"; raw: string }
  | { kind: "thought"; raw: string; expanded: boolean; seconds: number }
  | { kind: "tool"; name: string; argsSummary: string; result?: ToolInfo; expanded: boolean }
  | {
      kind: "plan";
      steps: { text: string; done: boolean; durationMs?: number }[];
      current: number;
      done: number;
      total: number;
      expanded: boolean;
    }
  | { kind: "turnend"; label: string };

// SGR colour sequences are safe to replay; every other escape sequence is
// dropped so model or tool text can never move the cursor or clear the screen.
const ANSI_SGR = /^\x1b\[[0-9;]*m/;
const ANSI_ANY = /^\x1b\[[0-9;?]*[ -/]*[@-~]|^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/;
const ZERO_WIDTH = /^[\p{M}\u1160-\u11ff\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f]$/u;

/** Terminal cell width of one code point (a compact wcwidth). Errs wide: a
 * character the terminal may draw in two cells must never be counted as one,
 * or a wrapped row silently paints over the frame below it. */
function charWidth(cp: number): number {
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (cp < 0x300) return 1;
  if (ZERO_WIDTH.test(String.fromCodePoint(cp))) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f1e6 && cp <= 0x1f1ff) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x1f774 && cp <= 0x1f77f) ||
    (cp >= 0x1f7d5 && cp <= 0x1f7ff) ||
    (cp >= 0x1f80c && cp <= 0x1f80f) ||
    (cp >= 0x1f848 && cp <= 0x1f84f) ||
    (cp >= 0x1f85a && cp <= 0x1f85f) ||
    (cp >= 0x1f888 && cp <= 0x1f88f) ||
    (cp >= 0x1f8ae && cp <= 0x1f8ff) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x1fa00 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) return 2;
  return 1;
}

/** Visible width of a string in terminal cells, ignoring ANSI sequences. */
export function visLen(s: string): number {
  let width = 0;
  for (let i = 0; i < s.length; ) {
    if (s[i] === "\x1b") {
      const m = ANSI_ANY.exec(s.slice(i)) ?? ANSI_SGR.exec(s.slice(i));
      i += m ? m[0].length : 1;
      continue;
    }
    const cp = s.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    if (ch === "\t") width += 4 - (width % 4);
    else width += charWidth(cp);
    i += ch.length;
  }
  return width;
}

/** Cut a colored string to a cell width without splitting escape codes or
 * double-width characters. Trailing SGR resets are kept so colour never
 * bleeds into the next row. */
export function truncateVisible(s: string, max: number): string {
  let out = "";
  let seen = 0;
  let cut = false;
  for (let i = 0; i < s.length; ) {
    if (s[i] === "\x1b") {
      const sgr = ANSI_SGR.exec(s.slice(i));
      if (sgr) {
        out += sgr[0];
        i += sgr[0].length;
        continue;
      }
      const esc = ANSI_ANY.exec(s.slice(i));
      i += esc ? esc[0].length : 1;
      continue;
    }
    const cp = s.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    i += ch.length;
    if (ch === "\n" || ch === "\r" || cp < 32 || (cp >= 0x7f && cp < 0xa0)) continue;
    const width = charWidth(cp);
    if (width > 0 && seen + width > max) {
      cut = true;
      continue;
    }
    if (cut) continue;
    out += ch;
    seen += width;
  }
  return out;
}

/** Wrap text to `width` cells, honouring explicit newlines and never splitting
 * an ANSI escape or a double-width character. Tabs expand to four-cell stops;
 * other control characters (and cursor-moving escapes) are dropped so model or
 * tool text cannot paint outside its row. `width` is clamped to at least 1. */
export function wrapAnsi(s: string, width: number): string[] {
  const w = Math.max(1, width);
  const rows: string[] = [];
  let row = "";
  let len = 0;
  const push = () => {
    rows.push(row);
    row = "";
    len = 0;
  };
  for (let i = 0; i < s.length; ) {
    if (s[i] === "\x1b") {
      const sgr = ANSI_SGR.exec(s.slice(i));
      if (sgr) {
        row += sgr[0];
        i += sgr[0].length;
        continue;
      }
      const esc = ANSI_ANY.exec(s.slice(i));
      i += esc ? esc[0].length : 1;
      continue;
    }
    const cp = s.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    i += ch.length;
    if (ch === "\n") {
      push();
      continue;
    }
    if (ch === "\t") {
      const n = 4 - (len % 4);
      for (let k = 0; k < n; k++) {
        if (len >= w) push();
        row += " ";
        len++;
      }
      continue;
    }
    if (ch === "\r" || cp < 32 || (cp >= 0x7f && cp < 0xa0)) continue;
    const cells = charWidth(cp);
    if (cells === 0) {
      row += ch;
      continue;
    }
    if (cells > w) {
      if (len >= w) push();
      row += "?";
      len++;
      if (len >= w) push();
      continue;
    }
    if (len + cells > w) push();
    row += ch;
    len += cells;
    if (len >= w) push();
  }
  rows.push(row);
  return rows;
}

/** Run the streamed reply's raw text through the highlighter in one pass. */
export function highlightRaw(raw: string, mode: ThemeMode): string {
  const h = new StreamHighlighter(useColor, mode);
  return h.push(raw) + h.flush();
}

function tone(text: string, t: Tone): string {
  // Text that already carries ANSI (a rendered plan, the banner) is left alone.
  if (/\x1b\[[0-9;]*m/.test(text)) return text;
  if (t === "warn") return c.yellow(text);
  if (t === "error") return c.red(text);
  return c.gray(text);
}

/** Render a file-edit diff with add/remove colours from the active palette. */
export function renderDiffLines(lines: DiffLine[], width: number, mode: ThemeMode): string[] {
  const p = paletteOf(mode);
  const rows: string[] = [];
  for (const l of lines) {
    if (l.kind === "ctx" && l.text === "…") {
      rows.push(c.dim("  …"));
      continue;
    }
    const color = l.kind === "add" ? p.diffAdd : l.kind === "del" ? p.diffDelete : p.textWeak;
    const marker = l.kind === "add" ? "+ " : l.kind === "del" ? "- " : "  ";
    const segs = wrapAnsi(l.text, Math.max(1, width - 2));
    segs.forEach((seg, i) => {
      const prefix = i === 0 ? marker : "  ";
      rows.push(ansi(color) + prefix + seg + ANSI_RESET);
    });
  }
  return rows;
}

/** Render one block to width-bounded rows (each row fits `width` cells). */
export function renderBlock(b: Block, width: number, mode: ThemeMode): string[] {
  switch (b.kind) {
    case "user": {
      const rows: string[] = [];
      for (const line of b.text.split("\n")) {
        const parts = wrapAnsi(line, Math.max(1, width - 2));
        for (const p of parts) rows.push(`${ACCENT}▌${RESET} ${c.bold(p)}`);
      }
      return rows.length ? rows : [`${ACCENT}▌${RESET} `];
    }
    case "content":
      return wrapAnsi(highlightRaw(b.raw, mode), width);
    case "thought": {
      const marker = c.dim(b.expanded ? "⌄" : "›");
      const head = `${marker} ${c.dim("✦ thought")}${b.seconds ? c.dim(` · ${b.seconds}s`) : ""}`;
      const rows = [truncateVisible(head, width)];
      if (b.expanded) {
        for (const r of wrapAnsi(c.dim(b.raw), width)) rows.push(r);
      }
      return rows;
    }
    case "tool": {
      const marker = c.dim(b.expanded ? "⌄" : "›");
      const badge =
        b.result?.diff && (b.result.adds || b.result.dels)
          ? ` ${c.green("+" + (b.result.adds ?? 0))} ${c.red("-" + (b.result.dels ?? 0))}`
          : "";
      const took = b.result?.took ? c.dim(` · ${b.result.took}`) : "";
      const head = `${marker} ${c.cyan("→")} ${c.bold(b.name)} ${c.dim(b.argsSummary)}${badge}${took}`;
      const rows = wrapAnsi(head, width);
      if (b.expanded && b.result) {
        const glyph = b.result.err ? c.red("✗") : b.result.warn ? c.yellow("!") : c.green("✓");
        const body = b.result.err ? c.red(b.result.summary) : b.result.warn ? c.yellow(b.result.summary) : c.dim(b.result.summary);
        const line = `  ${glyph} ${body}${b.result.took ? c.dim(" · " + b.result.took) : ""}`;
        for (const r of wrapAnsi(line, width)) rows.push(r);
        if (b.result.diff?.length) rows.push(...renderDiffLines(b.result.diff, width, mode));
        else if (b.result.body && !b.result.err) {
          for (const r of wrapAnsi(c.dim(b.result.body), width)) rows.push(r);
        }
      }
      return rows;
    }
    case "plan": {
      const marker = c.dim(b.expanded ? "⌄" : "›");
      const cur = b.current >= 0 ? b.steps[b.current]?.text ?? "" : "complete";
      const head = b.expanded
        ? `${marker} ${c.bold(`Plan ${b.done}/${b.total}`)}`
        : `${marker} ${c.bold(`Plan ${b.done}/${b.total}`)} ${c.dim("· " + cur)}`;
      const rows = [truncateVisible(head, width)];
      if (b.expanded) {
        b.steps.forEach((s, i) => {
          let row: string;
          if (s.done) {
            const took = s.durationMs !== undefined ? ` ${c.dim("· " + fmtDuration(s.durationMs))}` : "";
            row = `  ${c.dim("✔ " + s.text)}${took}`;
          } else if (i === b.current) {
            row = `  ${c.cyan("▶ " + s.text)}`;
          } else {
            row = `  ${c.gray("○ " + s.text)}`;
          }
          for (const r of wrapAnsi(row, width)) rows.push(r);
        });
      }
      return rows;
    }
    case "turnend":
      return [c.dim("■ " + b.label)];
    case "line":
      if (b.text === "") return [""];
      return wrapAnsi(tone(b.text, b.tone), width);
  }
}

interface Entry {
  block: Block;
  rows: string[];
  width: number;
  rev: number;
}

/** Retained conversation: append, update-in-place, and a cached flat view for
 * hit-testing (each screen line knows which block it belongs to). */
export class Transcript {
  private entries: Entry[] = [];
  private nextRev = 0;

  get length(): number {
    return this.entries.length;
  }

  /** Append a block; returns its index. */
  add(block: Block): number {
    this.entries.push({ block, rows: [], width: -1, rev: this.nextRev++ });
    return this.entries.length - 1;
  }

  /** Replace a block's content and invalidate its cached rows. */
  update(index: number, block: Block): void {
    const e = this.entries[index];
    if (!e) return;
    e.block = block;
    e.rev = this.nextRev++;
    e.width = -1; // force a re-render even if the width is unchanged
  }

  blockAt(index: number): Block | undefined {
    return this.entries[index]?.block;
  }

  /** Apply a transform to every block matching `pred` (repaints on next flatten). */
  updateAll(pred: (b: Block) => boolean, map: (b: Block) => Block): void {
    for (let i = 0; i < this.entries.length; i++) {
      if (pred(this.entries[i].block)) this.update(i, map(this.entries[i].block));
    }
  }

  /** Drop every block matching `pred`. */
  removeAll(pred: (b: Block) => boolean): void {
    this.entries = this.entries.filter((e) => !pred(e.block));
  }

  /** Drop every block (used when a resumed session replaces the transcript). */
  clear(): void {
    this.entries = [];
  }

  get lastIndex(): number {
    return this.entries.length - 1;
  }

  /** Drop the last block (used to discard an interrupted streamed reply). */
  pop(): Block | undefined {
    return this.entries.pop()?.block;
  }

  /** Flatten to display lines plus, per line, the owning block index. */
  flatten(width: number, mode: ThemeMode): { lines: string[]; owner: number[] } {
    const lines: string[] = [];
    const owner: number[] = [];
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i];
      if (e.width !== width) {
        e.rows = renderBlock(e.block, width, mode);
        e.width = width;
      }
      for (const r of e.rows) {
        lines.push(r);
        owner.push(i);
      }
    }
    return { lines, owner };
  }
}

/** Push only the screen rows that changed, using absolute cursor addressing.
 * Returns nothing; `prev` is updated in place. */
export function paintDiff(prev: string[], next: string[], cols: number): string {
  let out = "";
  for (let r = 0; r < next.length; r++) {
    const line = truncateVisible(next[r] ?? "", cols);
    if (prev[r] === line) continue;
    out += `\x1b[${r + 1};1H\x1b[2K` + line;
    prev[r] = line;
  }
  for (let r = next.length; r < prev.length; r++) {
    out += `\x1b[${r + 1};1H\x1b[2K`;
    prev[r] = "";
  }
  prev.length = next.length;
  return out;
}
