import { Terminal } from "@xterm/headless";

const MAX_PENDING_BYTES = 1024 * 1024;

/** Retained scrollback lines (oldest -> newest), in addition to the viewport. */
export const SCROLLBACK_LINES = 1000;

export class ScreenModel {
  private term: Terminal;
  private decoder = new TextDecoder("utf-8");
  private chain: Promise<void> = Promise.resolve();
  private _cols: number;
  private _rows: number;
  private pendingBytes = 0;
  /** Hook for terminal-emitted replies (e.g. DSR/CPR) to forward to the PTY. */
  onTerminalData: ((data: string) => void) | null = null;

  constructor(cols: number, rows: number) {
    this._cols = Math.max(1, Math.floor(cols));
    this._rows = Math.max(1, Math.floor(rows));
    this.term = this.create(this._cols, this._rows);
  }

  /** Bytes queued in xterm's write pipeline (bounded at 1MB). */
  get pending(): number {
    return this.pendingBytes;
  }

  get cols(): number {
    return this._cols;
  }

  get rows(): number {
    return this._rows;
  }

  private create(cols: number, rows: number): Terminal {
    const term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: SCROLLBACK_LINES });
    term.onData((d) => {
      try {
        this.onTerminalData?.(d);
      } catch {
        // terminal-emitted data never breaks the screen model
      }
    });
    return term;
  }

  private write(text: string): Promise<void> {
    if (!text) return Promise.resolve();
    return new Promise<void>((resolve) => {
      try {
        this.term.write(text, () => resolve());
      } catch {
        resolve(); // bad sequences are ignored, never thrown
      }
    });
  }

  feed(data: Uint8Array | string): Promise<void> {
    const bytes = typeof data === "string" ? data.length : data.byteLength;
    if (bytes === 0) return this.chain;
    // Under a byte flood, drop or coalesce new chunks so the write queue stays bounded.
    // seq and the raw ring buffer in SessionManager are unaffected.
    if (this.pendingBytes >= MAX_PENDING_BYTES) return this.chain;
    let text = typeof data === "string" ? data : this.decoder.decode(data, { stream: true });
    if (this.pendingBytes + text.length > MAX_PENDING_BYTES) {
      text = text.slice(-(MAX_PENDING_BYTES - this.pendingBytes));
    }
    if (!text) return this.chain;
    // Account at enqueue time so the 1MB cap actually engages during a flood;
    // release when this specific write completes.
    const size = text.length;
    this.pendingBytes += size;
    const p = this.chain
      .then(() => this.write(text))
      .finally(() => {
        this.pendingBytes = Math.max(0, this.pendingBytes - size);
      });
    this.chain = p.catch(() => {});
    return p;
  }

  lines(): string[] {
    const buf = this.term.buffer.active;
    const start = Math.max(0, Math.min(buf.baseY, Math.max(0, buf.length - 1)));
    const end = Math.min(buf.length, start + this._rows);
    const out: string[] = [];
    for (let i = start; i < end; i++) {
      out.push((buf.getLine(i)?.translateToString(true) ?? "").replace(/ +$/, ""));
    }
    while (out.length > 0 && out[out.length - 1] === "") out.pop();
    return out;
  }

  /** Every retained line oldest -> newest, including scrollback off the viewport. */
  historyLines(): string[] {
    const buf = this.term.buffer.active;
    const out: string[] = [];
    for (let i = 0; i < buf.length; i++) {
      out.push((buf.getLine(i)?.translateToString(true) ?? "").replace(/ +$/, ""));
    }
    while (out.length > 0 && out[out.length - 1] === "") out.pop();
    return out;
  }

  cursor(): { row: number; col: number } {
    const lines = this.lines();
    if (lines.length === 0) return { row: 0, col: 0 };
    const buf = this.term.buffer.active;
    return {
      row: Math.min(Math.max(buf.cursorY, 0), lines.length - 1),
      col: Math.min(Math.max(buf.cursorX, 0), this._cols - 1),
    };
  }

  resize(cols: number, rows: number): void {
    const c = Math.max(1, Math.floor(cols));
    const r = Math.max(1, Math.floor(rows));
    if (c === this._cols && r === this._rows) return;
    const saved = this.lines();
    if (typeof this.term.resize === "function") {
      this.term.resize(c, r);
      this._cols = c;
      this._rows = r;
      return;
    }
    const term = this.create(c, r);
    this._cols = c;
    this._rows = r;
    this.term = term;
    if (saved.length) void this.write(saved.join("\r\n"));
  }
}
