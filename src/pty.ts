import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize } from "node:path";
import { ScreenModel } from "./screen";

export interface ManagerConfig {
  maxSessions: number;
  bufferBytes: number;
  idleTtlMs: number;
  reaperMs: number;
  exitedKeepMs: number;
}

const CONFIG_SPECS: {
  key: keyof ManagerConfig;
  env: string;
  def: number;
  max: number;
}[] = [
  { key: "maxSessions", env: "PTY_DRIVE_MAX_SESSIONS", def: 32, max: 4096 },
  { key: "bufferBytes", env: "PTY_DRIVE_BUFFER_BYTES", def: 262144, max: 67108864 },
  { key: "idleTtlMs", env: "PTY_DRIVE_IDLE_TTL_MS", def: 600000, max: 86400000 },
  { key: "reaperMs", env: "PTY_DRIVE_REAPER_MS", def: 30000, max: 3600000 },
  { key: "exitedKeepMs", env: "PTY_DRIVE_EXITED_KEEP_MS", def: 60000, max: 86400000 },
];

const DEFAULT_CONFIG: ManagerConfig = {
  maxSessions: 32,
  bufferBytes: 262144,
  idleTtlMs: 600000,
  reaperMs: 30000,
  exitedKeepMs: 60000,
};

const MAX_SECRETS = 8;

export function loadConfig(env?: Record<string, string | undefined>): ManagerConfig {
  const source = env ?? process.env;
  const cfg = {} as ManagerConfig;
  for (const spec of CONFIG_SPECS) {
    const raw = source[spec.env];
    if (raw === undefined) {
      cfg[spec.key] = spec.def;
      continue;
    }
    const trimmed = raw.trim();
    const n = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
    if (Number.isSafeInteger(n) && n >= 1 && n <= spec.max) {
      cfg[spec.key] = n;
    } else {
      console.error(
        `pty-drive: invalid ${spec.env}=${JSON.stringify(raw)} (expected integer 1..${spec.max}); using default ${spec.def}`,
      );
      cfg[spec.key] = spec.def;
    }
  }
  return cfg;
}

export class SessionError extends Error {
  code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = "SessionError";
    this.code = code;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Readable immediate child directories only; unreadable/non-dir entries are skipped. */
function childDirs(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((e) => e.isDirectory() || (e.isSymbolicLink() && isDirectory(join(path, e.name))))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Candidate home directories for relative cwd fallbacks. `homedir()` is cached
 * at process start under Bun, so prefer the live $HOME; include the conventional
 * host home mount point too when Docker runs with /home/node bind-mounted.
 * Only existing directories are returned, deduped in priority order.
 */
export function cwdHomeCandidates(): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const candidate of [process.env.HOME, homedir(), "/home/node"]) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    if (isDirectory(candidate)) out.push(candidate);
  }
  return out;
}

/**
 * Resolve a start cwd. Absolute paths resolve as before; relative paths try the
 * server cwd first, then bounded fallbacks under each candidate home so
 * workspace-relative paths work when the server runs in Docker with the home
 * directory mounted. Tiers run in priority order across all homes (all homes at
 * tier 2 before tier 3, etc.); multiple matches in one tier are ambiguous.
 */
export function resolveStartCwd(
  input: string | undefined,
  serverCwd: string,
  homes: readonly string[],
): string {
  if (input === undefined || input === "") return serverCwd;

  if (isAbsolute(input)) {
    const cwd = normalize(input);
    if (isDirectory(cwd)) return cwd;
    throw new SessionError(
      "bad-cwd",
      `bad cwd: ${cwd} (resolved against server cwd ${serverCwd}; cwd paths are on the server filesystem, e.g. inside the Docker container)`,
    );
  }

  const githubDirs = homes.map((h) => join(h, "Documents", "GitHub"));
  const topDirs: string[] = [];
  const nestedDirs: string[] = [];
  for (const github of githubDirs) {
    const top = childDirs(github);
    for (const d1 of top) {
      topDirs.push(join(github, d1));
      for (const d2 of childDirs(join(github, d1))) {
        nestedDirs.push(join(github, d1, d2));
      }
    }
  }
  // Each tier has candidate paths in priority order; tier 1 wins if it matches.
  const tiers: string[][] = [
    [join(serverCwd, input)],
    homes.map((h) => join(h, input)),
    githubDirs.map((g) => join(g, input)),
    topDirs.map((d) => join(d, input)),
    nestedDirs.map((p) => join(p, input)),
  ];

  for (const tier of tiers) {
    const matches = tier.filter(isDirectory);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new SessionError(
        "bad-cwd",
        `ambiguous cwd: ${input} matches multiple directories: ${matches.join(", ")}; pass an absolute path`,
      );
    }
  }

  throw new SessionError(
    "bad-cwd",
    `bad cwd: ${tiers[0][0]} (resolved against server cwd ${serverCwd}; cwd paths are on the server filesystem, e.g. inside the Docker container; also tried $HOME fallbacks under ${homes.join(", ")})`,
  );
}

export type SessionState = "starting" | "running" | "idle" | "exited" | "killed";

export interface Session {
  id: string;
  command: string;
  args: string[];
  cwd: string;
  owner?: string;
  cols: number;
  rows: number;
  createdAtMs: number;
  seq: number;
  lastByteAt: number;
  lastCallAt: number;
  exited: boolean;
  exitCode: number | null;
  signal: string | null;
  killed: boolean;
  eofSeen: boolean;
  screen: ScreenModel;
  /** @internal */
  _proc: Bun.Subprocess;
  /** @internal */
  _chunks: Uint8Array[];
  /** @internal */
  _totalBytes: number;
  /** @internal */
  _secrets: string[];
  /** @internal */
  _secretSeen: Set<string>;
  /** @internal */
  _waiters: Set<(seq: number) => void>;
  /** @internal */
  _sendChain: Promise<void>;
  /** @internal */
  _killPromise: Promise<Session> | null;
  /** @internal */
  _exitPromise: Promise<void>;
  /** @internal */
  _exitedAt: number | null;
}

export interface StartInput {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  cols?: number;
  rows?: number;
  owner?: string;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const decoder = new TextDecoder("utf-8");

function newId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let out = "pty_";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export class SessionManager {
  private config: ManagerConfig;
  private sessions = new Map<string, Session>();
  private reaper: ReturnType<typeof setInterval> | null = null;
  private rawCache = new WeakMap<Session, { seq: number; text: string }>();

  constructor(config?: Partial<ManagerConfig>) {
    // Only read env defaults when no explicit config was supplied (no double warnings).
    this.config = config === undefined ? loadConfig() : { ...DEFAULT_CONFIG, ...config };
  }

  start(input: StartInput): Session {
    const serverCwd = process.cwd();
    const cwd = resolveStartCwd(input.cwd, serverCwd, cwdHomeCandidates());

    if (this.sessions.size >= this.config.maxSessions) {
      throw new SessionError("at-capacity", `at capacity: ${this.config.maxSessions}`);
    }

    const cols = Math.max(1, Math.floor(input.cols ?? 80));
    const rows = Math.max(1, Math.floor(input.rows ?? 24));
    const now = Date.now();
    let id = newId();
    while (this.sessions.has(id)) id = newId();

    const args = input.args ?? [];
    const session: Session = {
      id,
      command: input.command,
      args,
      cwd,
      owner: input.owner,
      cols,
      rows,
      createdAtMs: now,
      seq: 0,
      lastByteAt: now,
      lastCallAt: now,
      exited: false,
      exitCode: null,
      signal: null,
      killed: false,
      eofSeen: false,
      screen: new ScreenModel(cols, rows),
      _proc: undefined as unknown as Bun.Subprocess,
      _chunks: [],
      _totalBytes: 0,
      _secrets: [],
      _secretSeen: new Set(),
      _waiters: new Set(),
      _sendChain: Promise.resolve(),
      _killPromise: null,
      _exitPromise: Promise.resolve(),
      _exitedAt: null,
    };

    const chunk = (data: Uint8Array) => {
      try {
        if (data.byteLength === 0) return;
        const copy = new Uint8Array(data.byteLength);
        copy.set(data);
        session.seq++;
        session.lastByteAt = Date.now();
        session._chunks.push(copy);
        session._totalBytes += copy.byteLength;
        // Trim oldest whole chunks; if one chunk alone exceeds cap, keep its tail.
        while (session._totalBytes > this.config.bufferBytes) {
          if (session._chunks.length > 1) {
            const dropped = session._chunks.shift()!;
            session._totalBytes -= dropped.byteLength;
          } else {
            const only = session._chunks[0];
            const keep = new Uint8Array(only.subarray(only.byteLength - this.config.bufferBytes));
            session._chunks[0] = keep;
            session._totalBytes = keep.byteLength;
            break;
          }
        }
        void session.screen.feed(copy);
        for (const cb of session._waiters) {
          try {
            cb(session.seq);
          } catch {
            // waiters never break the data path
          }
        }
      } catch {
        // data callback never throws into Bun
      }
    };

    // Scrub server-owned env vars from the inherited base; caller-supplied env wins.
    const baseEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !k.startsWith("PTY_DRIVE_")) baseEnv[k] = v;
    }

    let proc: Bun.Subprocess;
    try {
      proc = Bun.spawn([input.command, ...args], {
        cwd,
        env: { ...baseEnv, ...input.env },
        terminal: {
          cols,
          rows,
          data(_t, data) {
            chunk(data);
          },
          // PTY stream close/EOF or read error. This is the ONLY source of eofSeen
          // (plus our own terminal.close()); leader exit alone does not set it.
          exit() {
            session.eofSeen = true;
            for (const cb of session._waiters) {
              try {
                cb(session.seq);
              } catch {
                // ignore
              }
            }
          },
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const enoent =
        /\bENOENT\b|no such file or directory|executable not found|not found/i.test(msg) ||
        (typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT");
      throw new SessionError(
        "spawn-failed",
        enoent ? `command not found: ${input.command}` : `spawn failed: ${msg}`,
      );
    }

    session._proc = proc;
    // Terminal-emitted protocol replies (DSR/CPR, etc.) go straight to the PTY,
    // bypassing the send queue so they never block behind queued user input.
    session.screen.onTerminalData = (data) => {
      try {
        proc.terminal?.write(data);
      } catch {
        // terminal already closed/EOF; ignore
      }
    };
    session._exitPromise = proc.exited.then((code) => {
      session.exited = true;
      session.exitCode = code;
      session.signal =
        proc.signalCode === null ? null : typeof proc.signalCode === "string" ? proc.signalCode : String(proc.signalCode);
      session._exitedAt = Date.now();
      // Leader exit is tracked separately from PTY EOF (terminal.exit / terminal.close).
      for (const cb of session._waiters) {
        try {
          cb(session.seq);
        } catch {
          // ignore
        }
      }
    });
    this.sessions.set(id, session);
    return session;
  }

  get(id: string): Session | undefined {
    return this.sessions.get(id);
  }

  list(owner?: string): Session[] {
    const all = [...this.sessions.values()];
    return owner === undefined ? all : all.filter((s) => s.owner === owner);
  }

  touch(id: string): void {
    const s = this.sessions.get(id);
    if (s) s.lastCallAt = Date.now();
  }

  resize(id: string, cols: number, rows: number): void {
    const s = this.sessions.get(id);
    if (!s) throw new SessionError("no-such-session", `no such session: ${id}`);
    if (s.exited || s.killed) throw new SessionError("exited", `session exited: ${id}`);
    const c = Math.max(1, Math.floor(cols));
    const r = Math.max(1, Math.floor(rows));
    try {
      s._proc.terminal?.resize?.(c, r);
    } catch {
      // terminal resize is best-effort
    }
    s.cols = c;
    s.rows = r;
    s.screen.resize(c, r);
    // Bun.Terminal.resize does not reliably deliver SIGWINCH to the child.
    // Signal explicitly so running programs re-read the PTY size.
    try {
      s._proc.kill("SIGWINCH");
    } catch {
      // already gone
    }
  }

  /** Serialize an operation with writes and other enqueued operations on one session. */
  enqueue<T>(id: string, fn: () => T | Promise<T>): Promise<Awaited<T>> {
    const s = this.sessions.get(id);
    if (!s) throw new SessionError("no-such-session", `no such session: ${id}`);
    const p = s._sendChain.then(fn) as Promise<Awaited<T>>;
    s._sendChain = p.then(
      () => {},
      () => {},
    );
    return p;
  }

  private assertWritable(s: Session): void {
    if (s.eofSeen || s._proc.terminal?.closed) {
      throw new SessionError("exited", `session closed: ${s.id}`);
    }
  }

  /** Write bytes inside an already-enqueued operation (no nested chain). */
  writeNow(id: string, bytes: string | Uint8Array): void {
    const s = this.sessions.get(id);
    if (!s) throw new SessionError("no-such-session", `no such session: ${id}`);
    this.assertWritable(s);
    s.lastCallAt = Date.now();
    s._proc.terminal?.write(bytes);
  }

  sendBytes(id: string, bytes: string | Uint8Array): Promise<void> {
    const s = this.sessions.get(id);
    if (!s) throw new SessionError("no-such-session", `no such session: ${id}`);
    this.assertWritable(s);
    return this.enqueue(id, () => {
      this.writeNow(id, bytes);
    });
  }

  private signalGroupAndLeader(s: Session, sig: NodeJS.Signals): void {
    // Bun.spawn with terminal makes the leader a process-group leader (pgid === pid),
    // so a negative-pid signal reaches grandchildren holding the PTY.
    try {
      process.kill(-s._proc.pid, sig);
    } catch {
      // leader has no group or group already gone; fall back to the leader pid
    }
    try {
      s._proc.kill(sig);
    } catch {
      // already gone
    }
  }

  async kill(id: string, signal: "TERM" | "KILL" = "TERM", graceMs = 1000): Promise<Session> {
    const s = this.sessions.get(id);
    if (!s) throw new SessionError("no-such-session", `no such session: ${id}`);
    // Even when the leader has exited and PTY EOF was seen, grandchildren may
    // still share the process group and the terminal fd may still be open. Clean
    // them up without flipping killed/state (exitCode and "exited" are preserved).
    if (s.exited && s.eofSeen) {
      this.signalGroupAndLeader(s, "SIGKILL");
      try {
        s._proc.terminal?.close();
      } catch {
        // already closed
      }
      return s;
    }
    if (s._killPromise) return s._killPromise;

    const run = (async () => {
      const sig: NodeJS.Signals = signal === "KILL" ? "SIGKILL" : "SIGTERM";
      this.signalGroupAndLeader(s, sig);
      if (signal === "TERM") {
        await Promise.race([s._exitPromise, sleep(Math.max(0, graceMs))]);
        if (!s.exited) {
          this.signalGroupAndLeader(s, "SIGKILL");
        }
      }
      await s._exitPromise;
      try {
        s._proc.terminal?.close();
      } catch {
        // already closed
      }
      s.eofSeen = true;
      s.killed = true;
      return s;
    })().finally(() => {
      s._killPromise = null;
    });
    s._killPromise = run;
    return run;
  }

  rawTail(id: string, maxBytes: number): string {
    const s = this.sessions.get(id);
    if (!s) throw new SessionError("no-such-session", `no such session: ${id}`);
    const limit = Math.max(0, Math.floor(maxBytes));
    if (limit === 0) return "";
    const parts: Uint8Array[] = [];
    let remaining = limit;
    for (let i = s._chunks.length - 1; i >= 0 && remaining > 0; i--) {
      const c = s._chunks[i];
      const take = Math.min(c.byteLength, remaining);
      parts.push(c.subarray(c.byteLength - take));
      remaining -= take;
    }
    parts.reverse();
    let text = "";
    if (parts.length > 0) {
      const total = parts.reduce((n, p) => n + p.byteLength, 0);
      const buf = new Uint8Array(total);
      let off = 0;
      for (const p of parts) {
        buf.set(p, off);
        off += p.byteLength;
      }
      text = decoder.decode(buf);
    }
    return this.redact(id, text, text);
  }

  /** Full unredacted raw ring buffer, cached until the next data chunk arrives. */
  private rawTextOf(s: Session): string {
    const cached = this.rawCache.get(s);
    if (cached && cached.seq === s.seq) return cached.text;
    const buf = new Uint8Array(s._totalBytes);
    let off = 0;
    for (const c of s._chunks) {
      buf.set(c, off);
      off += c.byteLength;
    }
    const text = decoder.decode(buf);
    this.rawCache.set(s, { seq: s.seq, text });
    return text;
  }

  /** Replace every registered secret in `text` with asterisks of equal length. */
  redact(id: string, text: string, liveContext = text): string {
    const s = this.sessions.get(id);
    if (!s) throw new SessionError("no-such-session", `no such session: ${id}`);
    if (!text || s._secrets.length === 0) return text;
    let out = text;
    for (const secret of s._secrets) {
      if (secret) out = out.split(secret).join("*".repeat(secret.length));
    }
    // Conservative pruning: an observed secret is kept as long as its bytes are
    // still in the raw ring buffer, live context, or rendered screen. A transient
    // screen flicker alone never unregisters a secret that may re-emit.
    const rawText = this.rawTextOf(s);
    const screenText = s.screen.lines().join("\n");
    s._secrets = s._secrets.filter((secret) => {
      if (!secret) return false;
      const present =
        rawText.includes(secret) || liveContext.includes(secret) || screenText.includes(secret);
      if (present) s._secretSeen.add(secret);
      return !s._secretSeen.has(secret) || present;
    });
    return out;
  }

  registerSecret(id: string, secret: string): void {
    const s = this.sessions.get(id);
    if (!s) throw new SessionError("no-such-session", `no such session: ${id}`);
    if (secret) {
      s._secrets.push(secret);
      if (s._secrets.length > MAX_SECRETS) s._secrets = s._secrets.slice(-MAX_SECRETS);
      // A re-registered secret must not be pruned before it appears again.
      s._secretSeen.delete(secret);
    }
  }

  stateOf(s: Session): SessionState {
    if (s.killed) return "killed";
    if (s.exited) return "exited";
    if (Date.now() - s.lastByteAt >= 250) return "idle";
    return s.seq === 0 ? "starting" : "running";
  }

  idleMsOf(s: Session): number {
    return Math.max(0, Date.now() - s.lastByteAt);
  }

  onData(id: string, cb: (seq: number) => void): () => void {
    const s = this.sessions.get(id);
    if (!s) throw new SessionError("no-such-session", `no such session: ${id}`);
    s._waiters.add(cb);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      s._waiters.delete(cb);
    };
  }

  exitedPromise(id: string): Promise<void> {
    const s = this.sessions.get(id);
    if (!s) throw new SessionError("no-such-session", `no such session: ${id}`);
    return s._exitPromise;
  }

  startReaper(): void {
    this.stopReaper();
    this.reaper = setInterval(() => {
      const now = Date.now();
      for (const [id, s] of this.sessions) {
        if (s.exited) {
          if (s._exitedAt !== null && now - s._exitedAt > this.config.exitedKeepMs) {
            this.remove(id);
          }
          continue;
        }
        if (
          now - s.lastCallAt > this.config.idleTtlMs &&
          now - s.lastByteAt > this.config.idleTtlMs
        ) {
          void this.kill(id, "TERM", 1000)
            .catch(() => {})
            .finally(() => this.remove(id));
        }
      }
    }, this.config.reaperMs);
    if (typeof this.reaper.unref === "function") this.reaper.unref();
  }

  stopReaper(): void {
    if (this.reaper) {
      clearInterval(this.reaper);
      this.reaper = null;
    }
  }

  remove(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    s._waiters.clear();
    // Always attempt a group kill (with leader fallback), including on exited
    // sessions whose grandchildren may still share the process group.
    this.signalGroupAndLeader(s, "SIGKILL");
    try {
      s._proc.terminal?.close();
    } catch {
      // ignore
    }
    s.eofSeen = true;
  }
}
