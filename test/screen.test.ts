import { describe, test, expect } from "bun:test";
import { ScreenModel } from "../src/screen";

const enc = new TextEncoder();

describe("ScreenModel", () => {
  test("empty screen", () => {
    const s = new ScreenModel(80, 24);
    expect(s.cols).toBe(80);
    expect(s.rows).toBe(24);
    expect(s.lines()).toEqual([]);
    expect(s.historyLines()).toEqual([]);
    expect(s.cursor()).toEqual({ row: 0, col: 0 });
  });

  test("plain text lines and CRLF handling", async () => {
    const s = new ScreenModel(40, 10);
    await s.feed("hello\r\nworld");
    expect(s.lines()).toEqual(["hello", "world"]);
    // Bare LF moves down without returning to column 0; CR resets column.
    await s.feed("\r\nnext");
    expect(s.lines()).toEqual(["hello", "world", "next"]);
  });

  test("ANSI color sequences do not corrupt text", async () => {
    const s = new ScreenModel(40, 10);
    await s.feed("\x1b[1;32mGreen\x1b[0m \x1b[38;5;208mOrange\x1b[39m\r\n\x1b]0;title\x07plain");
    expect(s.lines()).toEqual(["Green Orange", "plain"]);
  });

  test("cursor-addressed overwrite", async () => {
    const s = new ScreenModel(40, 10);
    await s.feed("hello");
    await s.feed("\rbye");
    expect(s.lines()).toEqual(["byelo"]);
    expect(s.cursor()).toEqual({ row: 0, col: 3 });
  });

  test("spinner redraw fixture ends on final frame", async () => {
    const s = new ScreenModel(40, 10);
    const frames = ["- loading", "\\ loading", "| loading", "/ loading", "✓ done"];
    for (const frame of frames) {
      await s.feed("\r\x1b[2K" + frame);
    }
    expect(s.lines()).toEqual(["✓ done"]);
    expect(s.cursor()).toEqual({ row: 0, col: 6 });
  });

  test("trailing blank lines removed, interior blanks kept", async () => {
    const s = new ScreenModel(40, 6);
    await s.feed("top\r\n\r\nmiddle\r\n\r\n\r\n");
    expect(s.lines()).toEqual(["top", "", "middle"]);
  });

  test("cursor after typing and clamping to grid", async () => {
    const s = new ScreenModel(20, 4);
    expect(s.cursor()).toEqual({ row: 0, col: 0 });
    await s.feed("abc\r\ndef");
    expect(s.cursor()).toEqual({ row: 1, col: 3 });
    await s.feed("\r\n");
    // Last line is blank and trimmed away; cursor clamps into remaining grid.
    expect(s.cursor().row).toBeLessThan(s.lines().length);
    await s.feed("\x1b[999;999H");
    expect(s.cursor()).toEqual({ row: s.lines().length - 1, col: 19 });
  });

  test("resize to smaller cols truncates lines", async () => {
    const s = new ScreenModel(20, 4);
    await s.feed("abcdefghijklmnopqrst");
    expect(s.lines()).toEqual(["abcdefghijklmnopqrst"]);
    s.resize(5, 4);
    expect(s.cols).toBe(5);
    expect(s.rows).toBe(4);
    expect(s.lines()).toEqual(["abcde"]);
    expect(s.cursor()).toEqual({ row: 0, col: 4 });
  });

  test("resize updates rows", () => {
    const s = new ScreenModel(20, 4);
    s.resize(10, 2);
    expect(s.cols).toBe(10);
    expect(s.rows).toBe(2);
  });

  test("feed split UTF-8 across chunks", async () => {
    const s = new ScreenModel(20, 4);
    const bytes = enc.encode("café ❯ ready");
    await s.feed(bytes.subarray(0, 4)); // splits the é bytes
    expect(s.lines()).toEqual(["caf"]);
    await s.feed(bytes.subarray(4, 7));
    await s.feed(bytes.subarray(7));
    expect(s.lines()).toEqual(["café ❯ ready"]);
  });

  test("unawaited feeds apply in order", async () => {
    const s = new ScreenModel(40, 6);
    const a = s.feed("first\r\n");
    const b = s.feed("second\r\n");
    const c = s.feed("third");
    await Promise.all([a, b, c]);
    expect(s.lines()).toEqual(["first", "second", "third"]);
  });

  test("unknown escape sequences are ignored", async () => {
    const s = new ScreenModel(40, 6);
    await s.feed("\x1b[?25l\x1b[?999h\x1b[=1hkeep\x1b[?25h");
    expect(s.lines()).toEqual(["keep"]);
  });

  test("historyLines retains scrolled-off output while lines stays viewport-only (FIX5)", async () => {
    const s = new ScreenModel(40, 10);
    let data = "";
    for (let i = 1; i <= 60; i++) data += `line-${i}\r\n`;
    await s.feed(data);
    await s.feed("");
    const viewport = s.lines();
    expect(viewport.join("\n")).not.toContain("line-1");
    expect(viewport.join("\n")).toContain("line-60");
    const history = s.historyLines();
    expect(history.length).toBeGreaterThanOrEqual(60);
    expect(history.join("\n")).toContain("line-1");
    expect(history.join("\n")).toContain("line-60");
  });

  test("feed backlog is bounded at 1MB pending and drains to zero (M9 I19, FIX2 #3)", async () => {
    const s = new ScreenModel(40, 6);
    const chunk = "x".repeat(65536);
    for (let i = 0; i < 40; i++) void s.feed(chunk); // 2.5MB queued
    // Bytes are accounted at feed() time, so the cap engages before any drain.
    expect(s.pending).toBeGreaterThan(0);
    expect(s.pending).toBeLessThanOrEqual(1024 * 1024 + 65536);
    await s.feed("");
    expect(s.pending).toBe(0);
  });

  test("onTerminalData is null by default and emits the CPR reply for DSR 6n (FIX8)", async () => {
    const plain = new ScreenModel(80, 24);
    expect(plain.onTerminalData).toBeNull();
    await plain.feed("ordinary text output");
    expect(plain.lines()).toEqual(["ordinary text output"]);

    const s = new ScreenModel(80, 24);
    await s.feed("hello");
    const replies: string[] = [];
    s.onTerminalData = (d) => replies.push(d);
    await s.feed("\x1b[6n");
    await s.feed("");
    const deadline = Date.now() + 1000;
    while (replies.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatch(/^\x1b\[1;6R$/);
  });
});
