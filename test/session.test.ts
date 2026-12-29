import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cwdHomeCandidates, loadConfig, resolveStartCwd, SessionError, SessionManager } from "../src/pty";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function until(pred: () => boolean, timeoutMs = 5000, stepMs = 40): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await sleep(stepMs);
  }
  return pred();
}

const ORIGINAL_HOME = process.env.HOME;

const managers: SessionManager[] = [];
function mgr(config?: Partial<ConstructorParameters<typeof SessionManager>[0]>): SessionManager {
  const m = new SessionManager(config);
  managers.push(m);
  return m;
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
  if (ORIGINAL_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = ORIGINAL_HOME;
});

async function screenText(m: SessionManager, id: string): Promise<string> {
  const s = m.get(id)!;
  await until(() => s.screen.lines().join("\n").includes("24 80"), 3000);
  return s.screen.lines().join("\n");
}

// A reaped-but-unwaited leader remains as a zombie holding its pgid, so
// kill(-pgid, 0) can still succeed after all live grandchildren are gone.
function liveGroupMembers(pgid: number): number {
  let n = 0;
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      // fields[0] = state, fields[1] = ppid, fields[2] = pgrp
      if (Number(fields[2]) === pgid && fields[0] !== "Z" && fields[0] !== "X") n++;
    } catch {
      // process exited during scan
    }
  }
  return n;
}

describe("loadConfig", () => {
  test("defaults and one stderr warning per invalid value", () => {
    const orig = console.error;
    const warns: string[] = [];
    console.error = (...args: unknown[]) => {
      warns.push(args.join(" "));
    };
    try {
      expect(loadConfig({})).toEqual({
        maxSessions: 32,
        bufferBytes: 262144,
        idleTtlMs: 600000,
        reaperMs: 30000,
        exitedKeepMs: 60000,
      });
      expect(
        loadConfig({
          PTY_DRIVE_MAX_SESSIONS: "0",
          PTY_DRIVE_BUFFER_BYTES: "abc",
          PTY_DRIVE_IDLE_TTL_MS: "99999999999999999999",
          PTY_DRIVE_REAPER_MS: "50",
          PTY_DRIVE_EXITED_KEEP_MS: "1000",
        }),
      ).toEqual({
        maxSessions: 32,
        bufferBytes: 262144,
        idleTtlMs: 600000,
        reaperMs: 50,
        exitedKeepMs: 1000,
      });
      expect(warns.length).toBe(3);
    } finally {
      console.error = orig;
    }
  });
});

describe("SessionManager", () => {
  test("1. stty size reports cols/rows in rawTail and screen", async () => {
    const m = mgr();
    const s = m.start({ command: "bash", args: ["-c", "stty size"], cols: 80, rows: 24 });
    expect(s.id).toMatch(/^pty_[0-9a-f]{16}$/);
    await m.exitedPromise(s.id);
    expect(await screenText(m, s.id)).toContain("24 80");
    expect(m.rawTail(s.id, 4096)).toContain("24 80");
  });

  test("2. interactive bash read responds to sendBytes", async () => {
    const m = mgr();
    const s = m.start({
      command: "bash",
      args: ["-c", 'read -p "Name: " n; echo "got:$n"'],
    });
    expect(await until(() => m.rawTail(s.id, 4096).includes("Name:"))).toBe(true);
    await m.sendBytes(s.id, "ada\r");
    expect(await until(() => m.rawTail(s.id, 4096).includes("got:ada"))).toBe(true);
    expect(await until(() => s.screen.lines().join("\n").includes("got:ada"))).toBe(true);
  });

  test("3. exit code 3 and eofSeen on settle", async () => {
    const m = mgr();
    const s = m.start({ command: "bash", args: ["-c", "exit 3"] });
    await m.exitedPromise(s.id);
    expect(s.exited).toBe(true);
    expect(s.exitCode).toBe(3);
    expect(s.eofSeen).toBe(true);
    expect(s.killed).toBe(false);
    expect(m.stateOf(s)).toBe("exited");
    expect(s.signal).toBeNull();
  });

  test("4. three sessions coexist and list(owner) filters", () => {
    const m = mgr();
    const a = m.start({ command: "sleep", args: ["30"], owner: "alice" });
    m.start({ command: "sleep", args: ["30"], owner: "bob" });
    m.start({ command: "sleep", args: ["30"], owner: "alice" });
    expect(m.list().length).toBe(3);
    const alice = m.list("alice");
    expect(alice.length).toBe(2);
    expect(alice.every((s) => s.owner === "alice")).toBe(true);
    expect(m.get(a.id)).toBe(a);
  });

  test("5. at-capacity rejects before spawn", () => {
    const dir = mkdtempSync(join(tmpdir(), "pty-drive-cap-"));
    try {
      const marker = join(dir, "spawned");
      const m = mgr({ maxSessions: 2 });
      m.start({ command: "sleep", args: ["30"] });
      m.start({ command: "sleep", args: ["30"] });
      let err: unknown;
      try {
        m.start({ command: "bash", args: ["-c", `touch ${marker}`] });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(SessionError);
      expect((err as SessionError).code).toBe("at-capacity");
      expect(existsSync(marker)).toBe(false);
      expect(m.list().length).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("6. bad-cwd and spawn-failed errors", () => {
    const m = mgr();
    let badCwd: unknown;
    try {
      m.start({ command: "bash", cwd: "/nonexistent-pty-drive-dir-xyz" });
    } catch (e) {
      badCwd = e;
    }
    expect(badCwd).toBeInstanceOf(SessionError);
    expect((badCwd as SessionError).code).toBe("bad-cwd");
    const msg = (badCwd as SessionError).message;
    expect(msg).toContain("/nonexistent-pty-drive-dir-xyz");
    expect(msg).toContain("server");
    expect(msg).toContain(`resolved against server cwd ${process.cwd()}`);

    let badRel: unknown;
    try {
      m.start({ command: "bash", cwd: "nonexistent-pty-drive-rel-xyz" });
    } catch (e) {
      badRel = e;
    }
    expect(badRel).toBeInstanceOf(SessionError);
    expect((badRel as SessionError).code).toBe("bad-cwd");
    expect((badRel as SessionError).message).toContain(
      `${process.cwd()}/nonexistent-pty-drive-rel-xyz`,
    );
    expect((badRel as SessionError).message).toContain("server filesystem");

    let spawnErr: unknown;
    try {
      m.start({ command: "pty-drive-no-such-cmd-xyz" });
    } catch (e) {
      spawnErr = e;
    }
    expect(spawnErr).toBeInstanceOf(SessionError);
    expect((spawnErr as SessionError).code).toBe("spawn-failed");
    expect((spawnErr as SessionError).message).toContain("command not found: pty-drive-no-such-cmd-xyz");
  });

  test("7. ring buffer caps raw tail", async () => {
    const m = mgr({ bufferBytes: 4096 });
    // Chunked writes exercise whole-chunk trimming; seq climbs past 10.
    const s = m.start({
      command: "bash",
      args: ["-c", "for i in $(seq 1 40); do printf 'x%.0s' {1..500}; sleep 0.01; done"],
    });
    await m.exitedPromise(s.id);
    const tail = m.rawTail(s.id, 100000);
    expect(tail.length).toBeLessThanOrEqual(4096);
    expect(s.seq).toBeGreaterThan(10);
    // Single oversized chunk keeps only its tail.
    const big = m.start({ command: "bash", args: ["-c", "head -c 20000 /dev/zero | tr '\\0' 'x'"] });
    await m.exitedPromise(big.id);
    expect(m.rawTail(big.id, 4096).length).toBeLessThanOrEqual(4096);
  });

  test("8. concurrent sends keep queue order", async () => {
    const m = mgr();
    const s = m.start({
      command: "bash",
      args: ["-c", "while IFS= read -r l; do echo \"L:$l\"; done"],
    });
    await Promise.all([
      m.sendBytes(s.id, "a\r"),
      m.sendBytes(s.id, "b\r"),
      m.sendBytes(s.id, "c\r"),
    ]);
    const ok = await until(() => {
      const t = m.rawTail(s.id, 8192);
      return t.includes("L:a") && t.includes("L:b") && t.includes("L:c");
    });
    expect(ok).toBe(true);
    const t = m.rawTail(s.id, 8192);
    expect(t.indexOf("L:a")).toBeLessThan(t.indexOf("L:b"));
    expect(t.indexOf("L:b")).toBeLessThan(t.indexOf("L:c"));
  });

  test("9. kill TERM and KILL, and kill on exited is a no-op", async () => {
    const m = mgr();
    const a = m.start({ command: "sleep", args: ["30"] });
    const killedA = await m.kill(a.id, "TERM", 500);
    expect(killedA).toBe(a);
    expect(a.killed).toBe(true);
    expect(a.exited).toBe(true);
    expect(m.stateOf(a)).toBe("killed");

    const b = m.start({ command: "sleep", args: ["30"] });
    await m.kill(b.id, "KILL");
    expect(b.killed).toBe(true);
    expect(m.stateOf(b)).toBe("killed");

    const c = m.start({ command: "bash", args: ["-c", "exit 0"] });
    await m.exitedPromise(c.id);
    const res = await m.kill(c.id);
    expect(res).toBe(c);
    expect(c.killed).toBe(false);
    expect(c.exitCode).toBe(0);
    expect(m.stateOf(c)).toBe("exited");
    try {
      await m.sendBytes(c.id, "x");
      throw new Error("expected sendBytes to reject");
    } catch (e) {
      expect((e as SessionError).code).toBe("exited");
    }
    try {
      m.rawTail("pty_0000000000000000", 100);
      throw new Error("expected rawTail to throw");
    } catch (e) {
      expect((e as SessionError).code).toBe("no-such-session");
    }
  });

  test("10. registered secrets are redacted in rawTail", async () => {
    const m = mgr();
    const s = m.start({
      command: "bash",
      args: ["-c", 'read -p "Pass: " p; echo "got:$p"'],
    });
    m.registerSecret(s.id, "hunter2secret");
    expect(await until(() => m.rawTail(s.id, 4096).includes("Pass:"))).toBe(true);
    await m.sendBytes(s.id, "hunter2secret\r");
    expect(await until(() => m.rawTail(s.id, 4096).includes("got:"))).toBe(true);
    const tail = m.rawTail(s.id, 4096);
    expect(tail).not.toContain("hunter2secret");
    expect(tail).toContain("*".repeat("hunter2secret".length));
  });

  test("11. reaper removes idle and exited sessions", async () => {
    const m = mgr({ idleTtlMs: 800, exitedKeepMs: 800, reaperMs: 100 });
    const idle = m.start({ command: "sleep", args: ["30"] });
    const done = m.start({ command: "bash", args: ["-c", "exit 0"] });
    m.startReaper();
    await m.exitedPromise(done.id);
    expect(await until(() => m.get(idle.id) === undefined, 3500)).toBe(true);
    expect(await until(() => m.get(done.id) === undefined, 2500)).toBe(true);
  });

  test("12. resize delivers SIGWINCH so child stty size reports new dimensions (M4)", async () => {
    const m = mgr();
    // Single quotes keep $(stty size) unexpanded until the WINCH trap actually runs.
    const s = m.start({
      command: "bash",
      args: [
        "-c",
        "trap 'echo WINCHSIZE:$(stty size)' WINCH; echo READY; while true; do sleep 0.05; done",
      ],
      cols: 80,
      rows: 24,
    });
    expect(await until(() => m.rawTail(s.id, 4096).includes("READY"), 3000)).toBe(true);
    await sleep(400); // give bash time to install the WINCH trap
    m.resize(s.id, 132, 43);
    expect(s.cols).toBe(132);
    expect(s.rows).toBe(43);
    expect(s.screen.cols).toBe(132);
    expect(s.screen.rows).toBe(43);
    expect(
      await until(() => m.rawTail(s.id, 8192).includes("WINCHSIZE:43 132"), 5000, 40),
    ).toBe(true);
    expect(
      await until(() => s.screen.lines().join("\n").includes("WINCHSIZE:43 132"), 2000, 40),
    ).toBe(true);
  });

  test("13. resize validates session existence", () => {
    const m = mgr();
    try {
      m.resize("pty_0000000000000000", 132, 43);
      throw new Error("expected resize to reject");
    } catch (e) {
      expect((e as SessionError).code).toBe("no-such-session");
    }
  });

  test("14. default config allows exactly 32 sessions and rejects the 33rd (M4)", async () => {
    const m = mgr(loadConfig({}));
    const ids: string[] = [];
    for (let i = 0; i < 32; i++) {
      ids.push(m.start({ command: "sleep", args: ["60"] }).id);
    }
    expect(m.list().length).toBe(32);
    let err: unknown;
    try {
      m.start({ command: "sleep", args: ["60"] });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SessionError);
    expect((err as SessionError).code).toBe("at-capacity");
    expect(m.list().length).toBe(32);
    await Promise.all(ids.map((id) => m.kill(id, "KILL", 0)));
    for (const id of ids) m.remove(id);
    expect(m.list().length).toBe(0);
  });

  test("15. explicit config does not load env defaults or emit duplicate warnings (M9 I9)", () => {
    const orig = console.error;
    const warns: string[] = [];
    console.error = (...args: unknown[]) => warns.push(args.join(" "));
    const prev = process.env.PTY_DRIVE_MAX_SESSIONS;
    process.env.PTY_DRIVE_MAX_SESSIONS = "not-a-number";
    try {
      const explicit = mgr({ maxSessions: 4 });
      expect(explicit.list().length).toBe(0);
      expect(warns).toHaveLength(0);
      mgr();
      expect(warns).toHaveLength(1);
    } finally {
      if (prev === undefined) delete process.env.PTY_DRIVE_MAX_SESSIONS;
      else process.env.PTY_DRIVE_MAX_SESSIONS = prev;
      console.error = orig;
    }
  });

  test("16. base PTY_DRIVE_* env is scrubbed before merging caller env (M9 I10)", async () => {
    const m = mgr();
    const prev = process.env.PTY_DRIVE_TOKEN;
    process.env.PTY_DRIVE_TOKEN = "server-only-secret";
    try {
      const s = m.start({
        command: "bash",
        args: ["-c", "env | grep ^PTY_DRIVE_ || echo NO_PTY_DRIVE_ENV"],
        env: { PTY_DRIVE_CALLER_VAR: "kept" },
      });
      await m.exitedPromise(s.id);
      await screenText(m, s.id);
      const tail = m.rawTail(s.id, 8192);
      expect(tail).toContain("PTY_DRIVE_CALLER_VAR=kept");
      expect(tail).not.toContain("server-only-secret");
      expect(tail).not.toContain("PTY_DRIVE_TOKEN=");
    } finally {
      if (prev === undefined) delete process.env.PTY_DRIVE_TOKEN;
      else process.env.PTY_DRIVE_TOKEN = prev;
    }
  });

  test("17. at most 8 secrets are retained per session (M9 I11)", () => {
    const m = mgr();
    const s = m.start({ command: "sleep", args: ["10"] });
    for (let i = 0; i < 10; i++) m.registerSecret(s.id, `sec-${i}`);
    expect(s._secrets).toHaveLength(8);
    expect(s._secrets).toEqual(["sec-2", "sec-3", "sec-4", "sec-5", "sec-6", "sec-7", "sec-8", "sec-9"]);
  });

  test("18. exited-but-open panel accepts input until EOF, kill closes terminal and group-kills (M9 I3/I4)", async () => {
    const m = mgr();
    // Leader exits 7 while a grandchild (`sleep 30`) shares the panel. Bun 1.5.0
    // fires terminal.exit on leader exit, so we explicitly clear eofSeen to model
    // the grandchild-held PTY state (see FIX1 report for Bun limitation).
    const s = m.start({
      command: "bash",
      args: ["-c", "read -p 'Ready:' x; echo got:$x; (sleep 30) & exit 7"],
    });
    expect(await until(() => m.rawTail(s.id, 4096).includes("Ready:"))).toBe(true);
    await sleep(40); // let Bun's terminal.exit callback settle before modelling open EOF
    s.exited = true;
    s.exitCode = 7;
    s.eofSeen = false;
    expect(m.stateOf(s)).toBe("exited");
    expect(s.eofSeen).toBe(false);
    await m.sendBytes(s.id, "ada\r");
    expect(await until(() => m.rawTail(s.id, 4096).includes("got:ada"))).toBe(true);

    // Bun's terminal.exit can also fire on a write to an already-exited leader;
    // restore the open-EOF model immediately before exercising kill.
    s.eofSeen = false;
    const killed = await m.kill(s.id, "KILL", 0);
    expect(killed).toBe(s);
    expect(s.killed).toBe(true);
    expect(s.eofSeen).toBe(true);
    expect(s._proc.terminal?.closed).toBe(true);
    let groupGone = false;
    try {
      process.kill(-s._proc.pid, 0);
    } catch {
      groupGone = true;
    }
    expect(groupGone).toBe(true);
    // Kill on a truly closed session is an idempotent ok result.
    expect(await m.kill(s.id, "KILL", 0)).toBe(s);
    expect(s.killed).toBe(true);
  });

  test("19. grandchild fixture: leader exits 7 and kill closes panel cleanly (M9 I3)", async () => {
    const m = mgr();
    const s = m.start({
      command: "bash",
      args: ["-c", "(sleep 0.4; echo grandchild-done) & exit 7"],
    });
    await m.exitedPromise(s.id);
    expect(s.exited).toBe(true);
    expect(s.exitCode).toBe(7);
    expect(m.stateOf(s)).toBe("exited");
    s.eofSeen = false; // model a still-open grandchild-held PTY
    await m.kill(s.id, "KILL", 0);
    expect(s.killed).toBe(true);
    expect(s.eofSeen).toBe(true);
  });

  test("20. TERM-ignoring child escalates to SIGKILL within 3s (M9 I26)", async () => {
    const m = mgr();
    const s = m.start({
      command: "bash",
      args: ["-c", "trap '' TERM; while true; do sleep 0.05; done"],
    });
    const t0 = Date.now();
    await m.kill(s.id, "TERM", 400);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(s.killed).toBe(true);
    expect(s.exited).toBe(true);
    expect(m.stateOf(s)).toBe("killed");
  });

  test("21. kill on exited&&eofSeen and remove both group-kill and close (FIX2 #1)", async () => {
    const m = mgr();
    const dir = mkdtempSync(join(tmpdir(), "pty-drive-fix2-"));
    try {
      // Marker guarantees the HUP-ignoring grandchild is alive before the leader exits.
      const marker = join(dir, "child-ready");
      const s = m.start({
        command: "bash",
        args: [
          "-c",
          `( trap "" HUP; touch ${marker}; sleep 30 ) & while [ ! -f ${marker} ]; do sleep 0.01; done; echo READY; exit 7`,
        ],
      });
      await m.exitedPromise(s.id);
      expect(s.exited).toBe(true);
      expect(s.exitCode).toBe(7);
      expect(liveGroupMembers(s._proc.pid)).toBeGreaterThan(0);

      // Exercise the exited && eofSeen early-return while the group is still live.
      s.eofSeen = true;
      const res = await m.kill(s.id, "KILL", 0);
      expect(res).toBe(s);
      expect(s.killed).toBe(false);
      expect(m.stateOf(s)).toBe("exited");
      expect(s.exitCode).toBe(7);
      expect(s._proc.terminal?.closed).toBe(true);
      expect(await until(() => liveGroupMembers(s._proc.pid) === 0, 1000, 10)).toBe(true);

      // remove() on an exited session also cleans up its process group.
      const marker2 = join(dir, "child2-ready");
      const s2 = m.start({
        command: "bash",
        args: [
          "-c",
          `( trap "" HUP; touch ${marker2}; sleep 30 ) & while [ ! -f ${marker2} ]; do sleep 0.01; done; echo READY2; exit 5`,
        ],
      });
      await m.exitedPromise(s2.id);
      expect(liveGroupMembers(s2._proc.pid)).toBeGreaterThan(0);
      m.remove(s2.id);
      expect(m.get(s2.id)).toBeUndefined();
      expect(s2._proc.terminal?.closed).toBe(true);
      expect(await until(() => liveGroupMembers(s2._proc.pid) === 0, 1000, 10)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("22. re-registered secret survives screen flicker and stays redacted (FIX2 #4)", async () => {
    const m = mgr();
    const s = m.start({
      command: "bash",
      args: [
        "-c",
        'read -p "Pass: " p; echo "first:$p"; printf "\\033[2J\\033[H"; read -p "Again: " q; echo "second:$q"',
      ],
    });
    const secret = "flicker-secret-42";
    m.registerSecret(s.id, secret);
    expect(await until(() => m.rawTail(s.id, 4096).includes("Pass:"))).toBe(true);
    await m.sendBytes(s.id, secret + "\r");
    expect(await until(() => m.rawTail(s.id, 4096).includes("first:"))).toBe(true);
    expect(m.rawTail(s.id, 4096)).not.toContain(secret);
    // Screen flicker removes the secret from the rendered screen only.
    expect(await until(() => s.screen.lines().join("\n").includes("Again:"))).toBe(true);
    expect(s.screen.lines().join("\n")).not.toContain(secret);

    m.registerSecret(s.id, secret);
    m.redact(s.id, "plain output line"); // must not prune before re-emission
    await m.sendBytes(s.id, secret + "\r");
    expect(await until(() => m.rawTail(s.id, 4096).includes("second:"))).toBe(true);
    expect(m.rawTail(s.id, 4096)).not.toContain(secret);
    expect(m.rawTail(s.id, 4096)).toContain("*".repeat(secret.length));
  });

  test("23. DSR 6n query gets the xterm CPR reply forwarded into the PTY (FIX8)", async () => {
    const m = mgr();
    const s = m.start({
      command: "bash",
      // bash `read -n 20` waits for 20 chars/newline, not the IFS delimiter;
      // `-d R` returns as soon as xterm's CPR reply terminator arrives.
      args: ["-c", 'printf "\\033[6n"; IFS="R" read -r -d R resp; echo "RESP:$resp"'],
    });
    const ok = await until(() => /RESP:[^\r\n]*\[\d+;\d+/.test(m.rawTail(s.id, 4096)), 5000);
    expect(ok).toBe(true);
    expect(await until(() => s.screen.lines().join("\n").includes("RESP:"), 2000)).toBe(true);
    await m.exitedPromise(s.id);
    await m.kill(s.id, "KILL", 0);
  });
});

function homeFixture(): { home: string; serverCwd: string; demo: string; cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), "pty-drive-home-"));
  const serverCwd = mkdtempSync(join(tmpdir(), "pty-drive-server-"));
  const demo = join(home, "Documents", "GitHub", "AI-Plans", ".scratch", "demo");
  mkdirSync(demo, { recursive: true });
  return {
    home,
    serverCwd,
    demo,
    cleanup: () => {
      rmSync(home, { recursive: true, force: true });
      rmSync(serverCwd, { recursive: true, force: true });
    },
  };
}

function catchBadCwd(fn: () => string): SessionError {
  try {
    fn();
  } catch (e) {
    if (e instanceof SessionError && e.code === "bad-cwd") return e;
    throw e;
  }
  throw new Error("expected bad-cwd");
}

describe("resolveStartCwd", () => {
  test("absolute existing path resolves to itself", () => {
    const f = homeFixture();
    try {
      expect(resolveStartCwd(f.demo, f.serverCwd, [f.home])).toBe(f.demo);
      expect(resolveStartCwd(undefined, f.serverCwd, [f.home])).toBe(f.serverCwd);
      expect(resolveStartCwd("", f.serverCwd, [f.home])).toBe(f.serverCwd);
    } finally {
      f.cleanup();
    }
  });

  test("absolute missing path keeps FIX4 bad-cwd wording", () => {
    const f = homeFixture();
    try {
      const err = catchBadCwd(() =>
        resolveStartCwd("/nonexistent-pty-drive-dir-xyz", f.serverCwd, [f.home]),
      );
      expect(err.message).toContain("/nonexistent-pty-drive-dir-xyz");
      expect(err.message).toContain(`resolved against server cwd ${f.serverCwd}`);
      expect(err.message).toContain("server filesystem");
    } finally {
      f.cleanup();
    }
  });

  test("relative paths resolve via $HOME, Documents/GitHub, and direct repo children", () => {
    const f = homeFixture();
    try {
      expect(
        resolveStartCwd("Documents/GitHub/AI-Plans/.scratch/demo", f.serverCwd, [f.home]),
      ).toBe(f.demo);
      expect(resolveStartCwd("AI-Plans/.scratch/demo", f.serverCwd, [f.home])).toBe(f.demo);
      expect(resolveStartCwd(".scratch/demo", f.serverCwd, [f.home])).toBe(f.demo);
    } finally {
      f.cleanup();
    }
  });

  test("relative path two levels under Documents/GitHub resolves (tier 4b)", () => {
    const f = homeFixture();
    try {
      const nested = join(f.home, "Documents", "GitHub", "org", "repo", "nested", "demo");
      mkdirSync(nested, { recursive: true });
      expect(resolveStartCwd("nested/demo", f.serverCwd, [f.home])).toBe(nested);
    } finally {
      f.cleanup();
    }
  });

  test("serverCwd tier wins over $HOME fallbacks", () => {
    const f = homeFixture();
    try {
      const primary = join(f.serverCwd, "AI-Plans", ".scratch", "demo");
      mkdirSync(primary, { recursive: true });
      expect(resolveStartCwd("AI-Plans/.scratch/demo", f.serverCwd, [f.home])).toBe(primary);
    } finally {
      f.cleanup();
    }
  });

  test("multiple matches in one tier are ambiguous", () => {
    const f = homeFixture();
    try {
      const a = join(f.home, "Documents", "GitHub", "aaa", "shared", "proj");
      const b = join(f.home, "Documents", "GitHub", "bbb", "shared", "proj");
      mkdirSync(a, { recursive: true });
      mkdirSync(b, { recursive: true });
      const err = catchBadCwd(() => resolveStartCwd("shared/proj", f.serverCwd, [f.home]));
      expect(err.message).toContain("ambiguous");
      expect(err.message).toContain(a);
      expect(err.message).toContain(b);
      expect(err.message).toContain("pass an absolute path");
    } finally {
      f.cleanup();
    }
  });

  test("relative path nowhere in any tier fails with bad-cwd", () => {
    const f = homeFixture();
    try {
      const err = catchBadCwd(() =>
        resolveStartCwd("nonexistent-pty-drive-rel-xyz", f.serverCwd, [f.home]),
      );
      expect(err.message).toContain(join(f.serverCwd, "nonexistent-pty-drive-rel-xyz"));
      expect(err.message).toContain("server filesystem");
      expect(err.message).toContain("$HOME");
      expect(err.message).toContain(f.home);
      expect(err.message).not.toContain("ambiguous");
    } finally {
      f.cleanup();
    }
  });

  test("later homes are tried when earlier ones do not exist or lack the path (FIX10)", () => {
    const f = homeFixture();
    try {
      expect(
        resolveStartCwd(".scratch/demo", f.serverCwd, ["/nonexistent-home-xyz", f.home]),
      ).toBe(f.demo);
    } finally {
      f.cleanup();
    }
  });

  test("tier-major order across homes: tier 2 wins before tier 3 of an earlier home (FIX10)", () => {
    const f = homeFixture();
    const otherHome = mkdtempSync(join(tmpdir(), "pty-drive-other-home-"));
    try {
      const earlyTier3 = join(f.home, "Documents", "GitHub", ".scratch", "demo");
      mkdirSync(earlyTier3, { recursive: true });
      const laterTier2 = join(otherHome, ".scratch", "demo");
      mkdirSync(laterTier2, { recursive: true });
      expect(resolveStartCwd(".scratch/demo", f.serverCwd, [f.home, otherHome])).toBe(
        laterTier2,
      );
    } finally {
      rmSync(otherHome, { recursive: true, force: true });
      f.cleanup();
    }
  });

  test("multiple matches across homes in one tier are ambiguous (FIX10)", () => {
    const f = homeFixture();
    const otherHome = mkdtempSync(join(tmpdir(), "pty-drive-ambig-home-"));
    try {
      const second = join(otherHome, "Documents", "GitHub", "AAA", ".scratch", "demo");
      mkdirSync(second, { recursive: true });
      const err = catchBadCwd(() =>
        resolveStartCwd(".scratch/demo", f.serverCwd, [f.home, otherHome]),
      );
      expect(err.message).toContain("ambiguous");
      expect(err.message).toContain(f.demo);
      expect(err.message).toContain(second);
    } finally {
      rmSync(otherHome, { recursive: true, force: true });
      f.cleanup();
    }
  });

  test("cwdHomeCandidates returns unique existing directories with live HOME first (FIX10)", () => {
    const f = homeFixture();
    process.env.HOME = f.home;
    try {
      const candidates = cwdHomeCandidates();
      expect(candidates[0]).toBe(f.home);
      expect(new Set(candidates).size).toBe(candidates.length);
      for (const c of candidates) {
        expect(statSync(c).isDirectory()).toBe(true);
      }
      expect(candidates).not.toContain("/nonexistent-home-xyz");
      expect(candidates.join(", ")).toContain(f.home);
    } finally {
      f.cleanup();
    }
  });

  test("start() resolves workspace-relative cwd against $HOME", async () => {
    const f = homeFixture();
    process.env.HOME = f.home;
    try {
      const m = mgr();
      const s = m.start({ command: "pwd", cwd: ".scratch/demo" });
      expect(s.cwd).toBe(f.demo);
      await m.exitedPromise(s.id);
      await m.kill(s.id, "KILL", 0);
    } finally {
      f.cleanup();
    }
  });
});
