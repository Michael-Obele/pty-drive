import { afterEach, describe, expect, test } from "bun:test";
import { McpServer } from "tmcp";
import { ValibotJsonSchemaAdapter } from "@tmcp/adapter-valibot";
import * as v from "valibot";
import { createServer } from "../src/index";
import { SessionManager } from "../src/pty";
import { createToolHandler, handleToolAction, ptyDriveSchema, registerPtyDrive } from "../src/tool";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type Env = Record<string, unknown>;
const managers: SessionManager[] = [];

function mgr(config?: Partial<ConstructorParameters<typeof SessionManager>[0]>): SessionManager {
  const m = new SessionManager(config);
  managers.push(m);
  return m;
}

async function call(m: SessionManager, input: Env): Promise<Env> {
  return handleToolAction(m, input);
}

async function until(pred: () => boolean, timeoutMs = 4000, stepMs = 30): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await sleep(stepMs);
  }
  return pred();
}

afterEach(async () => {
  for (const m of managers) {
    m.stopReaper();
    for (const s of m.list()) {
      try {
        await m.kill(s.id, "KILL", 0);
      } catch {
        // ignore
      }
      m.remove(s.id);
    }
  }
  managers.length = 0;
});

describe("ptyDriveSchema", () => {
  test("rejects unknown action, out-of-range dimensions, oversized fields", () => {
    const ok = (input: Env) => v.safeParse(ptyDriveSchema, input).success;
    expect(ok({ action: "nope" })).toBe(false);
    expect(ok({ action: "start", command: "bash", cols: 19 })).toBe(false);
    expect(ok({ action: "start", command: "bash", rows: 201 })).toBe(false);
    expect(ok({ action: "resize", sessionId: "x", cols: 501, rows: 24 })).toBe(false);
    expect(ok({ action: "start", command: "x".repeat(4097) })).toBe(false);
    expect(ok({ action: "start", command: "   " })).toBe(false);
    expect(ok({ action: "send", sessionId: "x", text: "a".repeat(8193) })).toBe(false);
    expect(ok({ action: "send", sessionId: "x", raw: "a".repeat(4097) })).toBe(false);
    expect(ok({ action: "wait_for", sessionId: "x", substring: "a".repeat(513) })).toBe(false);
    expect(ok({ action: "wait_for", sessionId: "x", timeoutMs: 249 })).toBe(false);
    expect(ok({ action: "start", command: "bash", env: { "bad-key": "v" } })).toBe(false);
    expect(ok({ action: "start", command: "bash", args: Array(129).fill("a") })).toBe(false);
    expect(ok({ action: "send", sessionId: "x", keys: Array(33).fill("a") })).toBe(false);
    expect(ok({ action: "send", sessionId: "x", keys: [] })).toBe(false);
    expect(ok({ action: "start", command: "bash", env: { KEY: "a\0b" } })).toBe(false);
  });
});

describe("handleToolAction", () => {
  test("start then read reports stty size 80x24", async () => {
    const m = mgr();
    const r = await call(m, { action: "start", command: "bash", args: ["-c", "stty size"] });
    expect(r.ok).toBe(true);
    expect(r.action).toBe("start");
    expect(r.sessionId).toMatch(/^pty_[0-9a-f]{16}$/);
    expect(r.command).toBe("bash");
    expect(r.args).toEqual(["-c", "stty size"]);
    expect(r.cols).toBe(80);
    expect(r.rows).toBe(24);
    expect(r.seq).toBe(0);
    expect(r.exitCode).toBeNull();
    expect(r.signal).toBeNull();
    expect(r.idleMs).toBe(0);
    expect(r.screen).toBeUndefined();

    const w = await call(m, { action: "wait_for", sessionId: r.sessionId, substring: "24 80", timeoutMs: 3000 });
    expect(w.ok).toBe(true);
    expect(w.matched).toBe(true);
    expect((w.screen as string[]).join("\n")).toContain("24 80");

    const read = await call(m, { action: "read", sessionId: r.sessionId });
    expect(read.ok).toBe(true);
    expect((read.screen as string[]).join("\n")).toContain("24 80");
    expect(read.cursor).toEqual({ row: 0, col: 0 });
    expect(read.prompt).toBeObject();
    expect(read.state).toBeString();
    expect(read.seq).toBeNumber();
    expect(read.idleMs).toBeNumber();
  });

  test("send text with enter drives a bash read prompt", async () => {
    const m = mgr();
    const start = await call(m, {
      action: "start",
      command: "bash",
      args: ["-c", 'read -p "Name: " n; echo "got:$n"'],
    });
    const id = start.sessionId as string;
    expect(await until(() => m.rawTail(id, 4096).includes("Name:"))).toBe(true);

    const sent = await call(m, { action: "send", sessionId: id, text: "ada", enter: true });
    expect(sent.ok).toBe(true);
    expect(sent.action).toBe("send");
    expect((sent.screen as string[]).join("\n")).toContain("got:ada");
    expect(sent.prompt).toBeObject();
  });

  test("keys cap 33 and unknown key are validation with zero bytes sent", async () => {
    const m = mgr();
    const start = await call(m, {
      action: "start",
      command: "bash",
      args: ["-c", 'read -p "Name: " n; echo "got:$n"'],
    });
    const id = start.sessionId as string;
    await until(() => m.rawTail(id, 4096).includes("Name:"));
    const before = m.rawTail(id, 4096);

    const cap = await call(m, { action: "send", sessionId: id, keys: Array(33).fill("a") });
    expect(cap.ok).toBe(false);
    expect((cap.error as Env).code).toBe("validation");

    const unknown = await call(m, { action: "send", sessionId: id, keys: ["notakey"] });
    expect(unknown.ok).toBe(false);
    expect((unknown.error as Env).code).toBe("validation");
    expect((unknown.error as Env).message).toContain("notakey");

    expect(m.rawTail(id, 4096)).toBe(before);
    const read = await call(m, { action: "read", sessionId: id });
    expect((read.screen as string[]).join("\n")).not.toContain("aaaa");
  });

  test("text 8193 and mode conflict are validation", async () => {
    const m = mgr();
    const start = await call(m, { action: "start", command: "sleep", args: ["30"] });
    const id = start.sessionId as string;
    const big = await call(m, { action: "send", sessionId: id, text: "a".repeat(8193) });
    expect(big.ok).toBe(false);
    expect((big.error as Env).code).toBe("validation");

    const conflict = await call(m, { action: "send", sessionId: id, keys: ["a"], text: "a" });
    expect(conflict.ok).toBe(false);
    expect((conflict.error as Env).code).toBe("validation");

    const rawConflict = await call(m, { action: "send", sessionId: id, raw: "\x1b[A", text: "a" });
    expect(rawConflict.ok).toBe(false);
    expect((rawConflict.error as Env).code).toBe("validation");

    const secretConflict = await call(m, { action: "send", sessionId: id, keys: ["a"], secret: true });
    expect(secretConflict.ok).toBe(false);
    expect((secretConflict.error as Env).code).toBe("validation");

    const enterConflict = await call(m, { action: "send", sessionId: id, keys: ["a"], enter: true });
    expect(enterConflict.ok).toBe(false);
    expect((enterConflict.error as Env).code).toBe("validation");
  });

  test("secret send redacts value in result JSON and rawTail", async () => {
    const m = mgr();
    const start = await call(m, {
      action: "start",
      command: "bash",
      args: ["-c", 'stty -echo; read -p "Pass: " p; stty echo; echo "auth:$([ -n "$p" ] && echo ok)"'],
    });
    const id = start.sessionId as string;
    expect(await until(() => m.rawTail(id, 4096).includes("Pass:"))).toBe(true);
    const secret = "hunter2secret";

    const sent = await call(m, { action: "send", sessionId: id, text: secret, secret: true, enter: true });
    expect(sent.ok).toBe(true);
    expect(JSON.stringify(sent)).not.toContain(secret);
    expect((sent.screen as string[]).join("\n")).toContain("auth:ok");

    const raw = await call(m, { action: "read", sessionId: id, raw: true });
    expect(raw.rawTail).toBeString();
    expect(raw.rawTail as string).not.toContain(secret);
    expect(raw.rawTail as string).toContain("auth:ok");
  });

  test("exited session reports exit fields and send returns exited with final screen", async () => {
    const m = mgr();
    const start = await call(m, { action: "start", command: "bash", args: ["-c", "exit 3"] });
    const id = start.sessionId as string;
    await m.exitedPromise(id);

    const read = await call(m, { action: "read", sessionId: id });
    expect(read.state).toBe("exited");
    expect(read.exitCode).toBe(3);
    expect(read.signal).toBeNull();
    expect(read.screen).toBeArray();

    const sent = await call(m, { action: "send", sessionId: id, text: "x" });
    expect(sent.ok).toBe(false);
    expect((sent.error as Env).code).toBe("exited");
    expect(sent.exitCode).toBe(3);
    expect(sent.screen).toBeArray();
  });

  test("no-such-session, malformed id, missing sessionId and at-capacity", async () => {
    const m = mgr({ maxSessions: 1 });
    const missing = await call(m, { action: "read", sessionId: "pty_0000000000000000" });
    expect(missing.ok).toBe(false);
    expect((missing.error as Env).code).toBe("no-such-session");

    const missingResize = await call(m, {
      action: "resize",
      sessionId: "pty_0000000000000000",
      cols: 100,
      rows: 40,
    });
    expect(missingResize.ok).toBe(false);
    expect((missingResize.error as Env).code).toBe("no-such-session");

    const malformed = await call(m, { action: "read", sessionId: "not-an-id" });
    expect((malformed.error as Env).code).toBe("no-such-session");

    const absent = await call(m, { action: "read" });
    expect((absent.error as Env).code).toBe("validation");

    const first = await call(m, { action: "start", command: "sleep", args: ["30"] });
    expect(first.ok).toBe(true);
    const cap = await call(m, { action: "start", command: "sleep", args: ["30"] });
    expect(cap.ok).toBe(false);
    expect((cap.error as Env).code).toBe("at-capacity");
  });

  test("start maps bad-cwd and spawn-failed", async () => {
    const m = mgr();
    const badCwd = await call(m, {
      action: "start",
      command: "bash",
      cwd: "/nonexistent-pty-drive-dir-xyz",
    });
    expect(badCwd.ok).toBe(false);
    expect((badCwd.error as Env).code).toBe("bad-cwd");

    const spawn = await call(m, { action: "start", command: "pty-drive-no-such-cmd-xyz" });
    expect(spawn.ok).toBe(false);
    expect((spawn.error as Env).code).toBe("spawn-failed");
  });

  test("wait_for substring and regex match, timeout is ok:true, bad regex is bad-pattern", async () => {
    const m = mgr();
    const start = await call(m, {
      action: "start",
      command: "bash",
      args: ["-c", 'read -p "Name: " n; echo "got:$n"'],
    });
    const id = start.sessionId as string;
    const matched = await call(m, { action: "wait_for", sessionId: id, substring: "Name:", timeoutMs: 3000 });
    expect(matched.ok).toBe(true);
    expect(matched.matched).toBe(true);
    expect(matched.matchedSeq).toBeNumber();
    expect((matched.screen as string[]).join("\n")).toContain("Name:");

    const re = await call(m, { action: "wait_for", sessionId: id, regex: "got:a", timeoutMs: 500 });
    expect(re.matched).toBe(false);
    await call(m, { action: "send", sessionId: id, text: "ada", enter: true });
    const re2 = await call(m, { action: "wait_for", sessionId: id, regex: "got:a", timeoutMs: 3000 });
    expect(re2.ok).toBe(true);
    expect(re2.matched).toBe(true);

    const timeout = await call(m, {
      action: "wait_for",
      sessionId: id,
      substring: "NEVER_APPEARS_XYZ",
      timeoutMs: 250,
      pollMs: 25,
    });
    expect(timeout.ok).toBe(true);
    expect(timeout.matched).toBe(false);
    expect(timeout.screen).toBeArray();

    const bad = await call(m, { action: "wait_for", sessionId: id, regex: "[unclosed", timeoutMs: 250 });
    expect(bad.ok).toBe(false);
    expect((bad.error as Env).code).toBe("bad-pattern");
    expect(bad.screen).toBeUndefined();
    expect(bad.prompt).toBeUndefined();
  });

  test("deltaSince unchanged minimises envelope; changed includes screen; raw overrides", async () => {
    const m = mgr();
    const start = await call(m, {
      action: "start",
      command: "bash",
      args: ["-c", 'read -p "Name: " n; echo "got:$n"'],
    });
    const id = start.sessionId as string;
    await until(() => m.rawTail(id, 4096).includes("Name:"));
    const first = await call(m, { action: "read", sessionId: id });
    const seq = first.seq as number;

    const unchanged = await call(m, { action: "read", sessionId: id, deltaSince: seq });
    expect(unchanged.ok).toBe(true);
    expect(unchanged.changedSince).toBe(false);
    expect(unchanged.unchanged).toBe(true);
    expect(unchanged.screen).toBeUndefined();
    expect(unchanged.cursor).toBeUndefined();
    expect(unchanged.prompt).toBeUndefined();

    const rawUnchanged = await call(m, { action: "read", sessionId: id, deltaSince: seq, raw: true });
    expect(rawUnchanged.screen).toBeArray();
    expect(rawUnchanged.rawTail).toBeString();
    expect(rawUnchanged.changedSince).toBe(false);

    await call(m, { action: "send", sessionId: id, text: "ada", enter: true });
    const changed = await call(m, { action: "read", sessionId: id, deltaSince: seq });
    expect(changed.changedSince).toBe(true);
    expect(changed.screen).toBeArray();
    expect((changed.screen as string[]).join("\n")).toContain("got:ada");
  });

  test("list filters by owner and never includes screen or raw text", async () => {
    const m = mgr();
    await call(m, { action: "start", command: "sleep", args: ["30"], owner: "alice" });
    await call(m, { action: "start", command: "sleep", args: ["30"], owner: "bob" });
    await call(m, { action: "start", command: "sleep", args: ["30"], owner: "alice" });

    const all = await call(m, { action: "list" });
    expect(all.ok).toBe(true);
    expect((all.sessions as Env[]).length).toBe(3);

    const alice = await call(m, { action: "list", owner: "alice" });
    const sessions = alice.sessions as Env[];
    expect(sessions.length).toBe(2);
    for (const s of sessions) {
      expect(s.owner).toBe("alice");
      expect(s.sessionId).toMatch(/^pty_[0-9a-f]{16}$/);
      expect(s.command).toBe("sleep");
      expect(s.args).toEqual(["30"]);
      expect(s.cwd).toBeString();
      expect(s.cols).toBe(80);
      expect(s.rows).toBe(24);
      expect(s.state).toBeString();
      expect(s.createdAtMs).toBeNumber();
      expect(s.idleMs).toBeNumber();
      expect(s.seq).toBeNumber();
      expect(s.screen).toBeUndefined();
      expect(s.rawTail).toBeUndefined();
      expect(s.prompt).toBeUndefined();
    }
  });

  test("resize updates dimensions and kill TERM yields state killed", async () => {
    const m = mgr();
    const start = await call(m, {
      action: "start",
      command: "bash",
      args: ["-c", "stty size; while IFS= read -r l; do stty size; done"],
    });
    const id = start.sessionId as string;
    await call(m, { action: "wait_for", sessionId: id, substring: "24 80", timeoutMs: 3000 });

    const resized = await call(m, { action: "resize", sessionId: id, cols: 100, rows: 40 });
    expect(resized.ok).toBe(true);
    expect(resized.cols).toBe(100);
    expect(resized.rows).toBe(40);
    expect(m.get(id)?.cols).toBe(100);
    expect(m.get(id)?.rows).toBe(40);
    expect(m.get(id)?.screen.cols).toBe(100);
    expect(m.get(id)?.screen.rows).toBe(40);
    const after = await call(m, { action: "send", sessionId: id, text: "", enter: true });
    expect((after.screen as string[]).join("\n")).toContain("40 100");

    const killed = await call(m, { action: "kill", sessionId: id });
    expect(killed.ok).toBe(true);
    expect(killed.state).toBe("killed");
    expect(killed.exitCode).toBeNumber();
  });

  test("semantic choose out-of-range returns no-such-option with prompt; toggle on unknown returns no-prompt", async () => {
    const m = mgr();
    const menu = await call(m, {
      action: "start",
      command: "bash",
      args: ["-c", "printf 'Pick:\\n❯ Alpha\\n  Beta\\n'; sleep 30"],
    });
    const id = menu.sessionId as string;
    expect(await until(() => m.rawTail(id, 4096).includes("Alpha"))).toBe(true);
    const before = m.rawTail(id, 4096);

    const badChoice = await call(m, { action: "send", sessionId: id, choose: 5 });
    expect(badChoice.ok).toBe(false);
    expect((badChoice.error as Env).code).toBe("no-such-option");
    expect(badChoice.prompt).toBeObject();
    expect((badChoice.prompt as Env).kind).toBe("select");
    expect(((badChoice.prompt as Env).options as Env[]).length).toBe(2);
    expect(m.rawTail(id, 4096)).toBe(before);

    const plain = await call(m, {
      action: "start",
      command: "bash",
      args: ["-c", "printf 'hello world\\n'; sleep 30"],
    });
    const pid = plain.sessionId as string;
    expect(await until(() => m.rawTail(pid, 4096).includes("hello world"))).toBe(true);
    const plainBefore = m.rawTail(pid, 4096);

    const noPrompt = await call(m, { action: "send", sessionId: pid, toggle: [0] });
    expect(noPrompt.ok).toBe(false);
    expect((noPrompt.error as Env).code).toBe("no-prompt");
    expect((noPrompt.prompt as Env).kind).toBe("unknown");
    expect(m.rawTail(pid, 4096)).toBe(plainBefore);
  });

  test("raw send passes bytes unchanged and createToolHandler/registerPtyDrive work", async () => {
    const m = mgr();
    const start = await call(m, {
      action: "start",
      command: "bash",
      args: ["-c", 'read -p "Name: " n; echo "got:$n"'],
    });
    const id = start.sessionId as string;
    await until(() => m.rawTail(id, 4096).includes("Name:"));
    const raw = await call(m, { action: "send", sessionId: id, raw: "ada\r" });
    expect(raw.ok).toBe(true);
    expect((raw.screen as string[]).join("\n")).toContain("got:ada");

    const handler = createToolHandler(m);
    const res = await handler({ action: "list" });
    expect(res.content[0].type).toBe("text");
    expect(JSON.parse(res.content[0].text).ok).toBe(true);

    const server = new McpServer(
      { name: "pty-drive-test", version: "0.1.0" },
      { adapter: new ValibotJsonSchemaAdapter(), capabilities: { tools: {} } },
    );
    registerPtyDrive(server, m);
    expect(server.hasMethod("tools/call")).toBe(true);
    const reply = await server.receive({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "pty_drive", arguments: { action: "list" } },
    });
    const replyObj = reply as { result?: { content?: Array<{ text: string }> } };
    expect(replyObj.result?.content?.[0]?.text).toBeString();
    expect(JSON.parse(replyObj.result!.content![0].text).ok).toBe(true);
  });

  test("real server returns validation envelope in text content, never isError (M9 C1)", async () => {
    const m = mgr();
    const server = createServer(m);
    const cases: Env[] = [
      { action: "bogus" },
      { action: "send", sessionId: "pty_0000000000000000", keys: Array(33).fill("a") },
      { action: "start" },
      { action: "send", sessionId: "pty_0000000000000000", keys: [] },
      { action: "start", command: 12 },
      { action: "start", command: "bash", env: { BAD: "a\0b" } },
    ];
    for (const [i, params] of cases.entries()) {
      const reply = (await server.receive({
        jsonrpc: "2.0",
        id: i + 1,
        method: "tools/call",
        params: { name: "pty_drive", arguments: params },
      })) as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
      expect(reply.result?.isError, `case ${i} must not be protocol isError`).not.toBe(true);
      const text = reply.result?.content?.[0]?.text;
      expect(text, `case ${i} must return text content`).toBeString();
      const env = JSON.parse(text!) as Env;
      expect(env.ok, `case ${i}: ${text}`).toBe(false);
      expect((env.error as Env).code, `case ${i}: ${text}`).toBe("validation");
    }
    const list = (await server.receive({
      jsonrpc: "2.0",
      id: 100,
      method: "tools/list",
      params: {},
    })) as any;
    const schema = list.result?.tools?.[0]?.inputSchema;
    expect(schema.properties.command.description).toContain("non-empty");
    expect(schema.properties.keys.description).toContain("1..32");
  });

  test("start requires non-empty string command and NUL-free env values", async () => {
    const m = mgr();
    const missing = await call(m, { action: "start" });
    expect(missing.ok).toBe(false);
    expect((missing.error as Env).code).toBe("validation");
    const blank = await call(m, { action: "start", command: "   " });
    expect((blank.error as Env).code).toBe("validation");
    const nulEnv = await call(m, { action: "start", command: "bash", env: { FOO: "a\0b" } });
    expect((nulEnv.error as Env).code).toBe("validation");
    expect(m.list()).toHaveLength(0);
  });

  test("echo-ON secret redacts from send result, read screen and rawTail (M9 I5)", async () => {
    const m = mgr();
    const start = await call(m, {
      action: "start",
      command: "bash",
      args: ["-c", 'read -p "Pass: " p; echo "auth:$([ -n "$p" ] && echo ok)"'],
    });
    const id = start.sessionId as string;
    expect(await until(() => m.rawTail(id, 4096).includes("Pass:"))).toBe(true);
    const secret = "echoed-secret-123";

    const sent = await call(m, { action: "send", sessionId: id, text: secret, secret: true, enter: true });
    expect(sent.ok).toBe(true);
    expect(JSON.stringify(sent)).not.toContain(secret);
    expect((sent.screen as string[]).join("\n")).toContain("*".repeat(secret.length));
    expect((sent.screen as string[]).join("\n")).toContain("auth:ok");
    expect(JSON.stringify(sent.prompt)).not.toContain(secret);

    const read = await call(m, { action: "read", sessionId: id });
    expect(JSON.stringify(read)).not.toContain(secret);
    expect((read.screen as string[]).join("\n")).toContain("auth:ok");

    const raw = await call(m, { action: "read", sessionId: id, raw: true });
    expect(raw.rawTail as string).not.toContain(secret);
    expect(raw.rawTail as string).toContain("*".repeat(secret.length));
    expect(raw.rawTail as string).toContain("auth:ok");
  });

  test("concurrent semantic sends serialize detect->translate->write (M9 I8)", async () => {
    const m = mgr();
    // Python fixture: logs every received key sequence, then renders the next
    // select with the cursor moved to Beta (index 1). A serialized second
    // choose:1 sends only ENTER; a raced one would send another DOWN+ENTER.
    const script = [
      "import sys, os",
      'os.write(1, ("\\x1b[2J\\x1b[H" + "Pick:\\n❯ Alpha\\n  Beta\\n  Gamma\\n").encode())',
      "f = sys.stdin.buffer",
      "while True:",
      "    b = f.read(1)",
      "    if not b: break",
      '    if b == b"\\x1b": b += f.read(2)',
      '    os.write(1, ("\\x1b[2J\\x1b[H" + "SEQ:" + b.hex() + "\\n" + "Pick:\\n  Alpha\\n❯ Beta\\n  Gamma\\n").encode())',
    ].join("\n");
    const start = await call(m, { action: "start", command: "python3", args: ["-c", script] });
    const id = start.sessionId as string;
    expect(await until(() => m.rawTail(id, 4096).includes("Alpha"))).toBe(true);

    const [a, b] = await Promise.all([
      call(m, { action: "send", sessionId: id, choose: 1 }),
      call(m, { action: "send", sessionId: id, choose: 1 }),
    ]);
    expect(a.ok, JSON.stringify(a)).toBe(true);
    expect(b.ok, JSON.stringify(b)).toBe(true);
    const raw = m.rawTail(id, 8192);
    // PTY ICRNL maps Enter (0x0d) to 0x0a on input.
    expect(raw.match(/SEQ:1b5b42/g)?.length ?? 0).toBe(1);
    expect(raw.match(/SEQ:0a/g)?.length ?? 0).toBe(2);
  });

  test("resize on exited session returns exited; unchanged read includes cols/rows", async () => {
    const m = mgr();
    const start = await call(m, {
      action: "start",
      command: "bash",
      args: ["-c", 'read -p "Name: " n; echo "got:$n"'],
    });
    const id = start.sessionId as string;
    expect(await until(() => m.rawTail(id, 4096).includes("Name:"))).toBe(true);
    const resized = await call(m, { action: "resize", sessionId: id, cols: 100, rows: 40 });
    expect(resized.ok).toBe(true);
    const unchanged = await call(m, { action: "read", sessionId: id, deltaSince: m.get(id)!.seq });
    expect(unchanged.unchanged).toBe(true);
    expect(unchanged.cols).toBe(100);
    expect(unchanged.rows).toBe(40);
    expect(unchanged.screen).toBeUndefined();

    await call(m, { action: "kill", sessionId: id, signal: "KILL", graceMs: 0 });
    await m.exitedPromise(id);
    const resizeExited = await call(m, { action: "resize", sessionId: id, cols: 90, rows: 30 });
    expect(resizeExited.ok).toBe(false);
    expect((resizeExited.error as Env).code).toBe("exited");
  });

  test("wait_for rejects nested-quantifier regex as bad-pattern before waiting", async () => {
    const m = mgr();
    const start = await call(m, { action: "start", command: "sleep", args: ["10"] });
    const id = start.sessionId as string;
    const nested = await call(m, { action: "wait_for", sessionId: id, regex: "(a+)+$", timeoutMs: 250 });
    expect(nested.ok).toBe(false);
    expect((nested.error as Env).code).toBe("bad-pattern");
    const normal = await call(m, { action: "wait_for", sessionId: id, regex: "^ready$", timeoutMs: 250 });
    expect(normal.ok).toBe(true);
    expect(normal.matched).toBe(false);
  });

  test("wait_for rejects quantified alternation as bad-pattern (FIX2 #7, FIX3 #2)", async () => {
    const m = mgr();
    const start = await call(m, { action: "start", command: "sleep", args: ["10"] });
    const id = start.sessionId as string;
    for (const pattern of [
      "(a|a)+$",
      "(a|aa)+$",
      "(a|b)*",
      "((a|a))+$",
      "(a|a){2,}$",
    ]) {
      const bad = await call(m, { action: "wait_for", sessionId: id, regex: pattern, timeoutMs: 250 });
      expect(bad.ok, pattern).toBe(false);
      expect((bad.error as Env).code, pattern).toBe("bad-pattern");
    }
    for (const pattern of ["(a|b)c", "(a|b)c$", "(ab)+$", "a{2,3}", "^ready$"]) {
      const ok = await call(m, { action: "wait_for", sessionId: id, regex: pattern, timeoutMs: 250 });
      expect(ok.ok, pattern).toBe(true);
      expect(ok.matched, pattern).toBe(false);
    }
  });

  test("every send mode writes inside enqueue; concurrent choose + raw stay atomic (FIX2 #2)", async () => {
    class TrackedManager extends SessionManager {
      depth = 0;
      writesOutsideEnqueue = 0;
      override enqueue<T>(id: string, fn: () => T | Promise<T>): Promise<Awaited<T>> {
        return super.enqueue(id, async () => {
          this.depth++;
          try {
            return await fn();
          } finally {
            this.depth--;
          }
        });
      }
      override writeNow(id: string, bytes: string | Uint8Array): void {
        if (this.depth === 0) this.writesOutsideEnqueue++;
        super.writeNow(id, bytes);
      }
    }
    const m = new TrackedManager();
    managers.push(m);
    // Python fixture renders a select prompt and logs each received read as one hex chunk.
    const script = [
      "import os",
      'os.write(1, ("Pick:\\n❯ Alpha\\n  Beta\\n").encode())',
      "while True:",
      "    b = os.read(0, 4096)",
      "    if not b: break",
      '    os.write(1, ("CHUNK:" + b.hex() + "\\n").encode())',
    ].join("\n");
    const start = await call(m, { action: "start", command: "python3", args: ["-c", script] });
    const id = start.sessionId as string;
    expect(await until(() => m.rawTail(id, 4096).includes("Alpha"))).toBe(true);

    const [a, b] = await Promise.all([
      call(m, { action: "send", sessionId: id, choose: 1 }),
      call(m, { action: "send", sessionId: id, raw: "ZZZ\r" }),
    ]);
    expect(a.ok, JSON.stringify(a)).toBe(true);
    expect(b.ok, JSON.stringify(b)).toBe(true);
    expect(m.writesOutsideEnqueue).toBe(0);
    const chunks = [...m.rawTail(id, 8192).matchAll(/CHUNK:([0-9a-f]+)/g)].map((x) => x[1]);
    // Both sends land as whole, non-interleaved chunks in enqueue order.
    expect(chunks).toEqual(["1b5b420a", "5a5a5a0a"]);

    // keys, text and secret:text also go through the same chain.
    for (const input of [
      { keys: ["a"] },
      { text: "b" },
      { text: "c", secret: true },
    ]) {
      const res = await call(m, { action: "send", sessionId: id, ...input });
      expect(res.ok, JSON.stringify(res)).toBe(true);
    }
    expect(m.writesOutsideEnqueue).toBe(0);
  });

  test("send settles on delayed output for exited-but-open panels (FIX2 #8)", async () => {
    const m = mgr();
    // Forked grandchild ignores HUP/TTIN, holds the PTY after leader exits with 7,
    // and answers input after a 35ms delay.
    const script = [
      "import os, signal, time",
      "signal.signal(signal.SIGHUP, signal.SIG_IGN)",
      "signal.signal(signal.SIGTTIN, signal.SIG_IGN)",
      "pid = os.fork()",
      "if pid == 0:",
      "    time.sleep(0.15)",
      "    b = os.read(0, 1024)",
      "    time.sleep(0.035)",
      "    os.write(1, b'RESP:' + b)",
      "    time.sleep(30)",
      "    os._exit(0)",
      "os.write(1, b'READY\\n')",
      "os._exit(7)",
    ].join("\n");
    const start = await call(m, { action: "start", command: "python3", args: ["-c", script] });
    const id = start.sessionId as string;
    const s = m.get(id)!;
    expect(await until(() => s.exited)).toBe(true);
    expect(s.exitCode).toBe(7);
    await sleep(160); // let the grandchild block in os.read before we answer
    s.eofSeen = false; // grandchild-held PTY (Bun may fire terminal.exit on leader exit)
    const t0 = Date.now();
    const sent = await call(m, { action: "send", sessionId: id, text: "ada", enter: true });
    expect(sent.ok, JSON.stringify(sent)).toBe(true);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(60);
    expect((sent.screen as string[]).join("\n")).toContain("RESP:ada");
    expect(sent.state).toBe("exited");
  });

  test("read history:true includes scrolled-off output while prompt stays viewport-based (FIX5)", async () => {
    const m = mgr();
    const start = await call(m, {
      action: "start",
      command: "bash",
      args: ["-c", 'for i in $(seq 1 50); do echo "line-$i"; done'],
    });
    const id = start.sessionId as string;
    await m.exitedPromise(id);

    const def = await call(m, { action: "read", sessionId: id });
    expect(def.ok).toBe(true);
    expect((def.screen as string[]).join("\n")).not.toContain("line-1");
    expect((def.screen as string[]).join("\n")).toContain("line-50");

    const hist = await call(m, { action: "read", sessionId: id, history: true });
    expect(hist.ok).toBe(true);
    expect((hist.screen as string[]).join("\n")).toContain("line-1");
    expect((hist.screen as string[]).join("\n")).toContain("line-50");
    expect(hist.cursor).toEqual(def.cursor);
    expect(hist.prompt).toEqual(def.prompt);
    expect(hist.seq).toBe(def.seq);

    const withRaw = await call(m, { action: "read", sessionId: id, history: true, raw: true });
    expect(withRaw.ok).toBe(true);
    expect((withRaw.screen as string[]).join("\n")).toContain("line-1");
    expect(withRaw.rawTail).toBeString();

    const bad = await call(m, { action: "read", sessionId: id, history: "yes" });
    expect(bad.ok).toBe(false);
    expect((bad.error as Env).code).toBe("validation");

    const promptStart = await call(m, {
      action: "start",
      command: "bash",
      args: ["-c", 'for i in $(seq 1 30); do echo "preamble-$i"; done; read -p "Name: " n; echo "got:$n"'],
    });
    const pid = promptStart.sessionId as string;
    expect(await until(() => m.rawTail(pid, 4096).includes("Name:"))).toBe(true);
    const promptRead = await call(m, { action: "read", sessionId: pid, history: true });
    expect(promptRead.ok).toBe(true);
    expect((promptRead.screen as string[]).join("\n")).toContain("preamble-1");
    expect((promptRead.prompt as Env).kind).toBe("text");
    expect(String((promptRead.prompt as Env).question)).toContain("Name:");
  });

  test("unexpected manager error maps to internal code and logs one bare stderr line", async () => {
    const m = mgr();
    const orig = console.error;
    const warns: string[] = [];
    console.error = (...args: unknown[]) => warns.push(args.join(" "));
    const broken = {
      list: () => {
        throw new Error("SECRET_LEAK_VALUE");
      },
    } as unknown as SessionManager;
    try {
      const res = await handleToolAction(broken, { action: "list" });
      expect(res.ok).toBe(false);
      expect((res.error as Env).code).toBe("internal");
      expect(JSON.stringify(res)).not.toContain("SECRET_LEAK_VALUE");
      expect(warns).toEqual(["pty-drive: internal tool error"]);
    } finally {
      console.error = orig;
    }
  });
});
