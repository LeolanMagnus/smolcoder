// Width handling for the full-screen TUI. A row that is wider than the
// terminal wraps and paints over the rows below it; when those rows are
// unchanged, the line diff never repaints them, so the frame stays corrupted.
const test = require("node:test");
const assert = require("node:assert/strict");
const { paintDiff, truncateVisible, visLen, wrapAnsi } = require("../dist/tui/render");

const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");
const hasControl = (s) => /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(s);

test("tui render: visible width counts terminal cells, not UTF-16 code units", () => {
  assert.equal(visLen("abc"), 3);
  assert.equal(visLen("漢"), 2, "CJK is double-width");
  assert.equal(visLen("a漢b"), 4);
  assert.equal(visLen("e\u0301"), 1, "a combining accent adds no cell");
  assert.equal(visLen("😀"), 2, "emoji are double-width");
  assert.equal(visLen("\x1b[31mred\x1b[0m"), 3, "SGR sequences add no cells");
});

test("tui render: wrapping keeps every row inside the requested cell width", () => {
  const rows = wrapAnsi("漢".repeat(100), 20);
  assert.ok(rows.length > 1);
  for (const row of rows) assert.ok(visLen(row) <= 20, `row too wide: ${JSON.stringify(row)}`);
  assert.equal(rows.join(""), "漢".repeat(100), "no text is lost");
});

test("tui render: tabs and control characters cannot overrun a row", () => {
  const rows = wrapAnsi("a\tb\n\r\x07c", 6);
  for (const row of rows) {
    assert.ok(visLen(row) <= 6, `row too wide: ${JSON.stringify(row)}`);
    assert.ok(!hasControl(row), "control characters are stripped");
    assert.ok(!row.includes("\t"), "tabs are expanded");
  }
  assert.match(rows.join(""), /a   b/, "a tab advances to the next four-cell stop");
  assert.equal(rows.join("").replace(/\s/g, ""), "abc");
});

test("tui render: cursor-moving escape sequences are dropped from model text", () => {
  const out = wrapAnsi("safe\x1b[2Jevil\x1b]0;title\x07", 40).join("");
  assert.doesNotMatch(out, /\x1b\[2J/);
  assert.doesNotMatch(out, /\x1b\]/);
  assert.match(out, /safeevil/);
});

test("tui render: truncation does not split wide characters and keeps SGR resets", () => {
  assert.equal(truncateVisible("abcdef", 3), "abc");
  assert.equal(visLen(truncateVisible("漢漢漢", 3)), 2, "the second wide glyph does not fit");
  const colored = truncateVisible("\x1b[31mabcdef\x1b[0m", 3);
  assert.equal(strip(colored), "abc");
  assert.match(colored, /\x1b\[0m$/, "the reset survives the cut");
});

test("tui render: paintDiff truncates wide lines to the terminal width", () => {
  const prev = [];
  const out = paintDiff(prev, ["漢".repeat(100)], 20);
  const line = out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  assert.ok(visLen(line) <= 20, `diff line too wide: ${JSON.stringify(line)}`);
});
