import type { McpServer } from "tmcp";
import { tool } from "tmcp/utils";
import * as v from "valibot";
import { encodeNamedKey } from "./keys";
import { detectPrompt, translateSemantic, type SemanticAnswer } from "./prompt";
import { SessionError, SessionManager, type Session } from "./pty";

const ACTIONS = ["start", "send", "read", "wait_for", "resize", "kill", "list"] as const;
type Action = (typeof ACTIONS)[number];

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NO_NUL_RE = /^[^\0]*$/;
const ID_RE = /^pty_[0-9a-f]{16}$/;

function intRange(min: number, max: number) {
  const hint = `must be an integer between ${min} and ${max}`;
  return v.pipe(v.number(hint), v.integer(hint), v.minValue(min, hint), v.maxValue(max, hint));
}

const shortString = (max: number) =>
  v.pipe(v.string("must be a string"), v.maxLength(max, `must be at most ${max} characters`));

export const ptyDriveSchema = v.object({
  action: v.picklist(ACTIONS, `must be one of: ${ACTIONS.join(", ")}`),
  sessionId: v.optional(v.string()),
  command: v.optional(
    v.pipe(
      shortString(4096),
      v.regex(/^(?=.*\S)[^\0]*$/, "command must be non-empty and contain no NUL bytes"),
    ),
  ),
  args: v.optional(
    v.pipe(
      v.array(
        v.pipe(shortString(4096), v.regex(NO_NUL_RE, "args entries must not contain NUL bytes")),
      ),
      v.maxLength(128, "args must have at most 128 entries"),
    ),
  ),
  cwd: v.optional(v.string("must be a string")),
  env: v.optional(
    v.record(
      v.pipe(v.string(), v.regex(ENV_KEY_RE, "env keys must match [A-Za-z_][A-Za-z0-9_]*")),
      v.pipe(shortString(8192), v.regex(NO_NUL_RE, "env values must not contain NUL bytes")),
    ),
  ),
  owner: v.optional(shortString(64)),
  cols: v.optional(intRange(20, 500)),
  rows: v.optional(intRange(5, 200)),
  keys: v.optional(
    v.pipe(
      v.array(v.string()),
      v.minLength(1, "keys must have at least 1 entry"),
      v.maxLength(32, "keys must have at most 32 entries"),
    ),
  ),
  text: v.optional(shortString(8192)),
  secret: v.optional(v.boolean()),
  raw: v.optional(v.union([shortString(4096), v.boolean()])),
  history: v.optional(v.boolean()),
  choose: v.optional(v.number()),
  toggle: v.optional(
    v.pipe(v.array(v.number()), v.maxLength(64, "toggle must have at most 64 entries")),
  ),
  confirm: v.optional(v.boolean()),
  answerText: v.optional(shortString(8192)),
  enter: v.optional(v.boolean()),
  rawBytes: v.optional(intRange(0, 65536)),
  deltaSince: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  substring: v.optional(
    v.pipe(
      v.string("must be a string"),
      v.minLength(1, "must be a non-empty string of at most 512 characters"),
      v.maxLength(512, "must be a non-empty string of at most 512 characters"),
    ),
  ),
  regex: v.optional(
    v.pipe(
      v.string("must be a string"),
      v.minLength(1, "must be a non-empty string of at most 512 characters"),
      v.maxLength(512, "must be a non-empty string of at most 512 characters"),
    ),
  ),
  timeoutMs: v.optional(intRange(250, 120000)),
  pollMs: v.optional(intRange(25, 1000)),
  signal: v.optional(v.picklist(["TERM", "KILL"])),
  graceMs: v.optional(intRange(0, 10000)),
});

type Input = v.InferOutput<typeof ptyDriveSchema>;

/**
 * Registered MCP schema: documents every field for tools/list but performs no
 * adapter-level rejection. All validation happens in handleToolAction so invalid
 * calls always return the {ok:false,error:{code}} envelope, never isError text.
 */
const REGISTERED_FIELDS = [
  "action",
  "sessionId",
  "command",
  "args",
  "cwd",
  "env",
  "owner",
  "cols",
  "rows",
  "keys",
  "text",
  "secret",
  "raw",
  "choose",
  "toggle",
  "confirm",
  "answerText",
  "enter",
  "rawBytes",
  "deltaSince",
  "substring",
  "regex",
  "timeoutMs",
  "pollMs",
  "signal",
  "graceMs",
] as const;

const FIELD_HINTS: Partial<Record<(typeof REGISTERED_FIELDS)[number], string>> = {
  action: "One of: start, send, read, wait_for, resize, kill, list",
  command: "start: non-empty executable name (no NUL)",
  args: "start: up to 128 strings (no NUL)",
  cwd: "start: directory on the server filesystem (inside the container when using Docker HTTP); relative paths also resolve under $HOME and $HOME/Documents/GitHub when unambiguous",
  env: "start: object of up to 64 env vars (no NUL values)",
  cols: "20..500 (start/resize)",
  rows: "5..200 (start/resize)",
  keys: "send: 1..32 named keys",
  text: "send: up to 8192 chars",
  raw: "send: raw string up to 4096 chars; read: boolean",
  choose: "send: 0-based select index",
  toggle: "send: up to 64 0-based multiselect indexes",
  regex: "wait_for: 1..512 chars, no nested quantifiers",
  substring: "wait_for: 1..512 chars",
  timeoutMs: "wait_for: 250..120000",
  pollMs: "wait_for: 25..1000",
  signal: "kill: TERM or KILL",
  graceMs: "kill: 0..10000",
};

const ptyDriveRegistrationSchema = v.looseObject(
  Object.fromEntries(
    REGISTERED_FIELDS.map((field) => [
      field,
      v.optional(FIELD_HINTS[field] ? v.pipe(v.unknown(), v.description(FIELD_HINTS[field]!)) : v.unknown()),
    ]),
  ) as Record<(typeof REGISTERED_FIELDS)[number], ReturnType<typeof v.optional>>,
);

const NESTED_QUANTIFIER_RE = /(\([^)]*[+*][^)]*\)\s*[+*])/;
const QUANTIFIER_AFTER_GROUP_RE = /^\s*(?:[+*]|\{\d+(?:,\d*)?\})/;

/** Heuristic guard for a |-containing group (possibly nested) under a quantifier. */
function hasQuantifiedAlternation(pattern: string): boolean {
  const stack: boolean[] = []; // whether each open group contains alternation
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "[") {
      i++;
      while (i < pattern.length && pattern[i] !== "]") {
        if (pattern[i] === "\\") i++;
        i++;
      }
      continue;
    }
    if (ch === "(") {
      stack.push(false);
      continue;
    }
    if (ch === "|" && stack.length > 0) {
      stack[stack.length - 1] = true;
      continue;
    }
    if (ch === ")") {
      const alternated = stack.pop() ?? false;
      if (alternated && QUANTIFIER_AFTER_GROUP_RE.test(pattern.slice(i + 1))) return true;
      if (alternated && stack.length > 0) stack[stack.length - 1] = true;
    }
  }
  return false;
}

export const TOOL_DESCRIPTION =
  "Drive an interactive CLI through a real PTY. Actions: start, send, read, wait_for, resize, kill, list. " +
  "The send result already returns the settled screen and detected prompt — decide the next send from it; only read when that prompt is unknown or absent, or after wait_for. " +
  "During installs, wait_for the done line instead of polling reads; treat the screen and prompt object as ground truth. " +
  "read accepts history: true (opt-in, token-expensive) to include scrolled-off output from retained scrollback. " +
  "Use named keys (raw only when no named key works); use secret:true when sending a secret with a human present. " +
  "cwd and default paths are on the server filesystem; with Docker HTTP that is the container filesystem, not the client's workspace, unless a volume is mounted. " +
  "Prefer documented CLI flags over PTY automation, drive one prompt at a time, and kill sessions when done.";

type Envelope = Record<string, unknown>;

interface IssueLike {
  path?: readonly { key: unknown }[];
  message: string;
}

function fail(action: unknown, code: string, message: string, extra?: Envelope): Envelope {
  return { ok: false, action, error: { code, message }, ...extra };
}

function issueMessage(issues: readonly IssueLike[]): string {
  const i = issues[0];
  const path = i.path?.map((p) => String(p.key)).join(".");
  return path ? `${path}: ${i.message}` : i.message;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function handleToolAction(
  manager: SessionManager,
  input: Record<string, unknown>,
): Promise<Envelope> {
  const action = typeof input?.action === "string" ? input.action : (input?.action ?? "");
  const parsed = v.safeParse(ptyDriveSchema, input);
  if (!parsed.success) {
    return fail(action, "validation", issueMessage(parsed.issues as IssueLike[]));
  }
  const args: Input = parsed.output;
  if (args.env !== undefined) {
    if (Object.keys(args.env).length > 64) {
      return fail(action, "validation", "env must have at most 64 entries");
    }
    for (const value of Object.values(args.env)) {
      if (typeof value !== "string" || value.includes("\0")) {
        return fail(action, "validation", "env values must not contain NUL bytes");
      }
    }
  }

  const session = (): Session | null => {
    if (args.sessionId === undefined) {
      throw new SessionError("validation", "sessionId is required");
    }
    if (!ID_RE.test(args.sessionId)) {
      throw new SessionError("no-such-session", `no such session: ${args.sessionId}`);
    }
    const s = manager.get(args.sessionId);
    if (!s) throw new SessionError("no-such-session", `no such session: ${args.sessionId}`);
    manager.touch(s.id);
    return s;
  };

  const snapshot = async (s: Session, history = false): Promise<Envelope> => {
    await s.screen.feed("");
    const cursor = s.screen.cursor();
    // Redact registered secrets from both the rendered screen and the detected
    // prompt (question + option labels), including when program echo is on.
    const viewport = s.screen.lines().map((line) => manager.redact(s.id, line));
    const lines = history
      ? s.screen.historyLines().map((line) => manager.redact(s.id, line))
      : viewport;
    return {
      sessionId: s.id,
      state: manager.stateOf(s),
      seq: s.seq,
      idleMs: manager.idleMsOf(s),
      exitCode: s.exitCode,
      signal: s.signal,
      screen: lines,
      cursor,
      // Prompt detection stays viewport-based: stale prompts in scrollback must not match.
      prompt: detectPrompt(viewport, cursor),
    };
  };

  const baseFields = (s: Session): Envelope => ({
    sessionId: s.id,
    state: manager.stateOf(s),
    seq: s.seq,
    idleMs: manager.idleMsOf(s),
    exitCode: s.exitCode,
    signal: s.signal,
  });

  try {
    switch (args.action) {
      case "start": {
        if (typeof args.command !== "string" || args.command.trim() === "" || args.command.includes("\0")) {
          throw new SessionError("validation", "command must be a non-empty string without NUL bytes");
        }
        const s = manager.start({
          command: args.command,
          args: args.args ?? [],
          cwd: args.cwd,
          env: args.env,
          cols: args.cols ?? 80,
          rows: args.rows ?? 24,
          owner: args.owner,
        });
        return {
          ok: true,
          action: "start",
          sessionId: s.id,
          state: manager.stateOf(s),
          command: s.command,
          args: [...s.args],
          cwd: s.cwd,
          ...(s.owner !== undefined ? { owner: s.owner } : {}),
          createdAtMs: s.createdAtMs,
          cols: s.cols,
          rows: s.rows,
          seq: 0,
          exitCode: null,
          signal: null,
          idleMs: 0,
        };
      }

      case "send": {
        const s = session()!;
        const modes = [
          "keys",
          "text",
          "raw",
          "choose",
          "toggle",
          "confirm",
          "answerText",
        ].filter((name) => args[name as keyof Input] !== undefined);
        if (modes.length !== 1) {
          throw new SessionError(
            "validation",
            "exactly one mode among keys, text, raw, choose, toggle, confirm, answerText is required",
          );
        }
        const mode = modes[0];
        if (args.secret === true && mode !== "text") {
          throw new SessionError("validation", "secret is legal only with text");
        }
        if (args.enter === true && mode !== "text") {
          throw new SessionError("validation", "enter is legal only with text");
        }
        if (mode === "keys" && (!Array.isArray(args.keys) || args.keys.length === 0)) {
          throw new SessionError("validation", "keys must have at least 1 entry");
        }

        const deliver = async (bytes: string): Promise<Envelope> => {
          const seqBeforeSend = s.seq;
          try {
            manager.writeNow(s.id, bytes);
          } catch (err) {
            if (err instanceof SessionError && err.code === "exited") {
              return fail(action, "exited", err.message, await snapshot(s));
            }
            throw err;
          }
          manager.touch(s.id);
          const sentAt = Date.now();
          const closed = () => s.eofSeen || Boolean(s._proc.terminal?.closed);
          // Leader exit alone does not close an exited-but-open panel: keep
          // settling for fresh output until EOF/close or the normal caps.
          while (Date.now() - sentAt < 600 && !closed()) {
            const fresh = s.seq > seqBeforeSend;
            if (fresh && manager.idleMsOf(s) >= 60) break;
            if (!fresh && Date.now() - sentAt >= 120) break;
            await sleep(20);
          }
          return { ok: true, action: "send", ...(await snapshot(s)) };
        };

        if (mode !== "choose" && mode !== "toggle" && mode !== "confirm" && mode !== "answerText") {
          let bytes = "";
          if (mode === "keys") {
            for (const name of args.keys!) {
              const encoded = encodeNamedKey(name);
              if (encoded === undefined) {
                throw new SessionError("validation", `unknown key: ${name}`);
              }
              bytes += encoded;
            }
          } else if (mode === "text") {
            if (args.secret === true && args.text!) manager.registerSecret(s.id, args.text!);
            bytes = args.text! + (args.enter === true ? "\r" : "");
          } else {
            if (typeof args.raw !== "string") {
              throw new SessionError("validation", "raw must be a string for send");
            }
            bytes = args.raw;
          }
          // Every send mode shares the per-session chain with semantic sends.
          return manager.enqueue(s.id, () => deliver(bytes));
        }

        // Semantic send: serialize detect -> translate -> write -> settle so
        // concurrent sends never translate against a stale prompt.
        return manager.enqueue(s.id, async () => {
          await s.screen.feed("");
          const lines = s.screen.lines().map((line) => manager.redact(s.id, line));
          const prompt = detectPrompt(lines, s.screen.cursor());
          const answer: SemanticAnswer = {
            choose: args.choose,
            toggle: args.toggle,
            confirm: args.confirm,
            answerText: args.answerText,
          };
          const translated = translateSemantic(prompt, answer);
          if (!translated.ok) {
            const extra = translated.code === "validation" ? {} : { prompt };
            return fail(action, translated.code, translated.message, extra);
          }
          return deliver(translated.bytes);
        });
      }

      case "read": {
        const s = session()!;
        if (args.raw !== undefined && typeof args.raw !== "boolean") {
          throw new SessionError("validation", "raw must be a boolean for read");
        }
        if (args.history !== undefined && typeof args.history !== "boolean") {
          throw new SessionError("validation", "history must be a boolean for read");
        }
        const wantRaw = args.raw === true;
        const snap = await snapshot(s, args.history === true);
        const result: Envelope = { ok: true, action: "read", ...snap };
        if (wantRaw) result.rawTail = manager.rawTail(s.id, args.rawBytes ?? 16384);
        if (args.deltaSince !== undefined) {
          const changed = s.seq > args.deltaSince;
          result.changedSince = changed;
          if (!changed && !wantRaw) {
            return {
              ok: true,
              action: "read",
              sessionId: s.id,
              state: snap.state,
              seq: snap.seq,
              idleMs: snap.idleMs,
              exitCode: snap.exitCode,
              signal: snap.signal,
              cols: s.cols,
              rows: s.rows,
              changedSince: false,
              unchanged: true,
            };
          }
          if (!changed) result.unchanged = true;
        }
        return result;
      }

      case "wait_for": {
        const s = session()!;
        const hasSub = args.substring !== undefined;
        const hasRegex = args.regex !== undefined;
        if (hasSub === hasRegex) {
          throw new SessionError("validation", "exactly one of substring or regex is required");
        }
        let matcher: (text: string) => boolean;
        if (hasRegex) {
          // Heuristic guard against catastrophic backtracking (not a full regex sandbox).
          if (NESTED_QUANTIFIER_RE.test(args.regex!) || hasQuantifiedAlternation(args.regex!)) {
            return fail(
              action,
              "bad-pattern",
              "invalid regex: nested quantifiers or quantified alternation are not allowed",
            );
          }
          let re: RegExp;
          try {
            re = new RegExp(args.regex!);
          } catch (err) {
            return fail(
              action,
              "bad-pattern",
              `invalid regex: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          matcher = (text) => re.test(text);
        } else {
          const needle = args.substring!;
          matcher = (text) => text.includes(needle);
        }
        const timeoutMs = args.timeoutMs ?? 10000;
        const pollMs = args.pollMs ?? 100;
        const deadline = Date.now() + timeoutMs;
        void manager.exitedPromise(s.id).catch(() => {});
        let wake = () => {};
        const off = manager.onData(s.id, () => wake());
        try {
          for (;;) {
            await s.screen.feed("");
            if (matcher(s.screen.lines().join("\n"))) {
              return {
                ok: true,
                action: "wait_for",
                matched: true,
                matchedSeq: s.seq,
                ...(await snapshot(s)),
              };
            }
            // Final flush: a chunk or exit may have landed while the chain was settling.
            if (s.exited || Date.now() >= deadline) {
              await s.screen.feed("");
              if (matcher(s.screen.lines().join("\n"))) {
                return {
                  ok: true,
                  action: "wait_for",
                  matched: true,
                  matchedSeq: s.seq,
                  ...(await snapshot(s)),
                };
              }
              return { ok: true, action: "wait_for", matched: false, ...(await snapshot(s)) };
            }
            const left = Math.min(pollMs, deadline - Date.now());
            await new Promise<void>((resolve) => {
              let settled = false;
              const finish = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve();
              };
              const timer = setTimeout(finish, left);
              wake = finish;
            });
          }
        } finally {
          off();
        }
      }

      case "resize": {
        const s = session()!;
        if (args.cols === undefined || args.rows === undefined) {
          throw new SessionError("validation", "cols and rows are required for resize");
        }
        manager.resize(s.id, args.cols, args.rows);
        return { ok: true, action: "resize", ...baseFields(s), cols: s.cols, rows: s.rows };
      }

      case "kill": {
        const s = session()!;
        await manager.kill(s.id, args.signal ?? "TERM", args.graceMs ?? 3000);
        return { ok: true, action: "kill", ...baseFields(s) };
      }

      case "list": {
        const sessions = manager.list(args.owner).map((s) => ({
          sessionId: s.id,
          command: s.command,
          args: [...s.args],
          cwd: s.cwd,
          cols: s.cols,
          rows: s.rows,
          state: manager.stateOf(s),
          ...(s.owner !== undefined ? { owner: s.owner } : {}),
          createdAtMs: s.createdAtMs,
          idleMs: manager.idleMsOf(s),
          seq: s.seq,
        }));
        return { ok: true, action: "list", sessions };
      }
    }
  } catch (err) {
    if (err instanceof SessionError) return fail(action, err.code, err.message);
    console.error("pty-drive: internal tool error");
    return fail(action, "internal", "internal error");
  }
}

export function createToolHandler(
  manager: SessionManager = new SessionManager(),
): (input: Record<string, unknown>) => Promise<{ content: Array<{ type: "text"; text: string }> }> {
  return async (input) => tool.text(JSON.stringify(await handleToolAction(manager, input)));
}

export function registerPtyDrive(server: McpServer, manager: SessionManager): void {
  (server as unknown as McpServer<typeof ptyDriveRegistrationSchema>).tool(
    { name: "pty_drive", description: TOOL_DESCRIPTION, schema: ptyDriveRegistrationSchema },
    (input) => createToolHandler(manager)(input as Record<string, unknown>),
  );
}
