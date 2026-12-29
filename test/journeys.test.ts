// M7 acceptance: real stdio MCP driving interactive CLIs end to end.
// Covers sv create (select/text/confirm/multiselect + install) and
// shadcn-svelte init + add (select/text/confirm + component multiselect),
// plus fast failure-mode rows.
// 33rd-session cap and secret redaction rows are already covered in
// test/tool.test.ts (no-such-session at-capacity, secret send redacts value).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..");
// Per-journey envelope ceilings are the C3 clean-run baselines: the agent-optimal
// driver (send-result decisions + wait_for on the done line) must stay strictly below.
const ENVELOPE_CEILINGS = { j1: 16180, init: 18969, add: 7455 } as const;
const MAX_JOURNEY_READS = 14;
const WAIT_TIMEOUT_MS = 120_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type Env = Record<string, any>;
type Prompt = {
  kind: string;
  question?: string;
  options?: Array<{ index: number; label: string; selected: boolean }>;
  cursorIndex?: number | null;
  default?: boolean;
};

type Stats = { reads: number; sends: number; calls: number; envelopeChars: number };

class StdioMcp {
  private proc!: Bun.Subprocess;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private buf = "";
  private pumpDone: Promise<void>;
  stderr = "";
  stats: Stats = { reads: 0, sends: 0, calls: 0, envelopeChars: 0 };

  private get stdin(): { write(data: string): number; end(): void } {
    const s = this.proc.stdin;
    if (!s || typeof s === "number") throw new Error("stdin is not a pipe");
    return s as unknown as { write(data: string): number; end(): void };
  }

  private get stdout(): ReadableStream<Uint8Array> {
    const s = this.proc.stdout;
    if (!s || typeof s === "number") throw new Error("stdout is not a pipe");
    return s;
  }

  private get stderrStream(): ReadableStream<Uint8Array> {
    const s = this.proc.stderr;
    if (!s || typeof s === "number") throw new Error("stderr is not a pipe");
    return s;
  }

  constructor() {
    this.proc = Bun.spawn(["bun", "src/index.ts"], {
      cwd: REPO,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const decoder = new TextDecoder();
    const reader = this.stdout.getReader();
    this.pumpDone = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          this.buf += decoder.decode(value, { stream: true });
          let nl: number;
          while ((nl = this.buf.indexOf("\n")) >= 0) {
            const line = this.buf.slice(0, nl).trim();
            this.buf = this.buf.slice(nl + 1);
            if (!line) continue;
            let msg: any;
            try {
              msg = JSON.parse(line);
            } catch {
              continue;
            }
            if (typeof msg.id !== "number") continue;
            const waiter = this.pending.get(msg.id);
            if (waiter) {
              this.pending.delete(msg.id);
              clearTimeout(waiter.timer);
              waiter.resolve(msg);
            }
          }
        }
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        for (const w of this.pending.values()) {
          clearTimeout(w.timer);
          w.reject(e);
        }
        this.pending.clear();
      }
    })();
    void new Response(this.stderrStream)
      .text()
      .then((t) => {
        this.stderr = t;
      })
      .catch(() => {});
  }

  private request(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    const frame = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request ${method} timed out`));
      }, 180_000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.stdin.write(frame);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private notify(method: string, params: Record<string, unknown> = {}): void {
    this.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async init(): Promise<void> {
    const res = await this.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "journeys", version: "0.1.0" },
    });
    if (res.error || res.result?.serverInfo?.name !== "pty-drive") {
      throw new Error(`initialize failed: ${JSON.stringify(res)}`);
    }
    this.notify("notifications/initialized");
  }

  async call(action: string, params: Record<string, unknown> = {}): Promise<Env> {
    this.stats.calls++;
    if (action === "send") this.stats.sends++;
    if (action === "read") this.stats.reads++;
    const res = await this.request("tools/call", {
      name: "pty_drive",
      arguments: { action, ...params },
    });
    const text: string = res.result?.content?.[0]?.text ?? "{}";
    this.stats.envelopeChars += text.length;
    if (res.error) throw new Error(`MCP error: ${JSON.stringify(res.error)}`);
    return JSON.parse(text) as Env;
  }

  async close(): Promise<void> {
    try {
      this.stdin.end();
    } catch {
      // already closed
    }
    await Promise.race([this.proc.exited, sleep(1500)]);
    if (this.proc.exitCode === null) {
      try {
        this.proc.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
    await Promise.race([this.pumpDone, sleep(500)]);
  }
}

let client: StdioMcp;

beforeAll(async () => {
  client = new StdioMcp();
  await client.init();
});

afterAll(async () => {
  if (client) {
    try {
      const list = await client.call("list");
      for (const s of (list.sessions ?? []) as Env[]) {
        try {
          await client.call("kill", { sessionId: s.sessionId, signal: "KILL", graceMs: 0 });
        } catch {
          // session may already be gone
        }
      }
    } catch {
      // server already gone
    }
    await client.close();
  }
});

type DriveOptions = {
  label: string;
  /** Answer for the first text prompt (project name). Later text prompts accept defaults (""). */
  textAnswer?: string;
  /** Journey 1: toggle Tailwind CSS in the sv create add-ons multiselect. */
  tailwind?: boolean;
  /** Journey 2: component labels to toggle in shadcn-svelte add multiselect. */
  components?: string[];
  /** Done line to wait for once when the phase enters long-running output. */
  donePattern: string;
  /** Send count after which no more interactive prompts are expected (install phase). */
  progressAfterSends: number;
  maxSends?: number;
  timeoutMs?: number;
};

type DriveResult = {
  final: Env;
  finalScreenChars: number;
  screenTail: string;
  paths: string[];
  sends: number;
  reads: number;
  envelopeChars: number;
  wallMs: number;
};

function findOption(prompt: Prompt, re: RegExp): number {
  return (prompt.options ?? []).findIndex((o) => re.test(o.label));
}

// Agent-optimal driver: one initial read, then decide from the CURRENT envelope's
// prompt (initial read, send results, wait_for results). Send results already carry
// the settled screen+prompt, so no re-read follows a send. Progress phases use a
// single wait_for on the done line instead of polling read.
async function driveToExit(sessionId: string, opts: DriveOptions): Promise<DriveResult> {
  const startedAt = Date.now();
  const deadline = startedAt + (opts.timeoutMs ?? 420_000);
  const maxSends = opts.maxSends ?? 30;
  const before = { ...client.stats };
  const paths: string[] = [];
  let textCount = 0;
  let tailwindToggled = false;
  let tailwindConfirmed = false;
  let componentsToggled = false;
  let componentsConfirmed = false;
  let unknownStreak = 0;
  let lastUnknownSeq = -1;
  let idlePolls = 0;
  let progressWaited = false;
  let sends = 0;
  let lastSeq = -1;
  let lastScreen = "";
  let final: Env | null = null;

  const fail = (reason: string): never => {
    const msg =
      `[${opts.label}] ${reason}\n` +
      `sends=${sends} paths=${JSON.stringify(paths)}\n` +
      `screen tail:\n${lastScreen.slice(-3000)}`;
    console.log(msg);
    throw new Error(msg);
  };

  const adopt = (e: Env): Env => {
    const text: string = ((e.screen as string[]) ?? []).join("\n");
    if (text) lastScreen = text;
    if (typeof e.seq === "number") lastSeq = e.seq as number;
    return e;
  };
  const readDelta = async (): Promise<Env> => {
    const readParams: Record<string, unknown> = { sessionId };
    if (lastSeq >= 0) readParams.deltaSince = lastSeq;
    const r = await client.call("read", readParams);
    if (!r.ok) fail(`read failed: ${JSON.stringify(r.error)}`);
    return adopt(r);
  };
  // Long-running output (install steps) is waited on once via wait_for's done line;
  // one envelope replaces the read polls that used to repeat the whole screen.
  const progressRe = /(Installing|Resolving|added \d+ packages|Success!|Building|Downloading)/i;

  try {
    let env = adopt(await client.call("read", { sessionId }));
    if (!env.ok) fail(`initial read failed: ${JSON.stringify(env.error)}`);

    while (Date.now() < deadline && sends < maxSends) {
      if (env.state === "exited") {
        final = env;
        break;
      }

      const screen: string = ((env.screen as string[]) ?? []).join("\n");
      const prompt = (env.prompt ?? { kind: "unknown", options: [], cursorIndex: null }) as Prompt;
      // Clack keeps answered questions as ◇ lines in the same frame and uses ●/◻ glyphs
      // that the generic prompt detector does not treat as cursors. Scope decisions to
      // the last active ◆ block (and drop install progress lines inside it).
      const activeStart = screen.lastIndexOf("◆");
      let block = activeStart >= 0 ? screen.slice(activeStart) : "";
      const installAt = block.lastIndexOf("Installing dependencies with npm");
      if (installAt >= 0) block = block.slice(installAt);
      if (process.env.PTY_DRIVE_JOURNEYS_DEBUG) {
        console.log(
          `[${opts.label}] seq=${lastSeq} state=${env.state} action=${env.action} matched=${env.matched} prompt=${JSON.stringify(prompt)} block=${JSON.stringify(block.slice(-200))}`,
        );
      }
      let sendParams: Record<string, unknown> | null = null;
      let path = "";

      // --- Journey 1 sv create add-ons: semantic toggle preferred, raw fallback proven in S1.
      const addonsPrompt = /What would you like to add to your project/i.test(block);
      if (opts.tailwind && addonsPrompt && !tailwindToggled) {
        if (
          prompt.kind === "multiselect" &&
          prompt.cursorIndex != null &&
          findOption(prompt, /Tailwind/i) >= 0
        ) {
          const idx = findOption(prompt, /Tailwind/i);
          sendParams = { toggle: [idx] };
          tailwindToggled = true;
          tailwindConfirmed = true;
          path = "j1:semantic-toggle-tailwind";
        } else {
          // S1 order: Prettier, ESLint, Vitest, Playwright, Tailwind CSS (5th item).
          sendParams = { keys: ["down", "down", "down", "down", "space"] };
          tailwindToggled = true;
          path = "j1:raw-down4-space-tailwind";
        }
      } else if (opts.tailwind && addonsPrompt && tailwindToggled && !tailwindConfirmed) {
        sendParams = { keys: ["enter"] };
        tailwindConfirmed = true;
        path = "j1:raw-enter-addons";
      }

      // --- Journey 2 shadcn-svelte add components: semantic toggle preferred, raw fallback in S2.
      const componentsPrompt = /Which components would you like to add/i.test(block);
      if (!sendParams && opts.components && componentsPrompt && !componentsToggled) {
        const idxs = opts.components.map((name) => findOption(prompt, new RegExp(`^${name}$`, "i")));
        if (
          prompt.kind === "multiselect" &&
          prompt.cursorIndex != null &&
          idxs.every((i) => i >= 0)
        ) {
          sendParams = { toggle: idxs };
          componentsToggled = true;
          componentsConfirmed = true;
          path = "j2:semantic-toggle-components";
        } else {
          // Derive raw key steps from the visible checkbox list when possible.
          const rows = block
            .split("\n")
            .map((l) => l.trim().replace(/^[│┃|]\s*/, ""))
            .filter((l) => /^[◻◼□■]/.test(l));
          const keys: string[] = [];
          let cursor = 0;
          for (const name of opts.components) {
            const idx = rows.findIndex((l) =>
              new RegExp(`^[◻◼□■]\\s*${name}(\\s|$)`, "i").test(l),
            );
            const target = idx >= 0 ? idx : opts.components.indexOf(name);
            while (cursor < target) {
              keys.push("down");
              cursor++;
            }
            while (cursor > target) {
              keys.push("up");
              cursor--;
            }
            keys.push("space");
          }
          sendParams = { keys };
          componentsToggled = true;
          path = `j2:raw-toggle-components:${JSON.stringify(keys)}`;
        }
      } else if (
        !sendParams &&
        opts.components &&
        componentsToggled &&
        !componentsConfirmed &&
        componentsPrompt
      ) {
        sendParams = { keys: ["enter"] };
        componentsConfirmed = true;
        path = "j2:raw-enter-components";
      }

      // --- Text prompts: first answer sets the project name; all later ones accept the default.
      const knownTextQuestion =
        /Where would you like your project to be created/i.test(block) ||
        /Where is your global CSS file/i.test(block) ||
        /Configure the import alias/i.test(block);
      if (!sendParams && (prompt.kind === "text" || knownTextQuestion)) {
        const answer = textCount === 0 ? (opts.textAnswer ?? "") : "";
        textCount++;
        if (prompt.kind === "text") {
          sendParams = { answerText: answer };
          path = `semantic:text:${textCount}`;
        } else {
          sendParams = { text: answer, enter: true };
          path = `fallback:text-enter:${textCount}`;
        }
      }

      // --- Semantic answers for detected select / confirm / multiselect prompts.
      if (!sendParams && prompt.kind === "select") {
        sendParams = { choose: prompt.cursorIndex ?? 0 };
        path = `semantic:choose:${prompt.cursorIndex ?? 0}`;
      } else if (!sendParams && prompt.kind === "confirm") {
        sendParams = { confirm: prompt.default ?? true };
        path = `semantic:confirm:${prompt.default ?? true}`;
      } else if (!sendParams && prompt.kind === "multiselect") {
        sendParams = { keys: ["enter"] };
        path = "semantic:multiselect-enter-default";
      }

      // --- Unknown prompt: press Enter when a prompt is visible; otherwise wait for output.
      if (!sendParams) {
        const awaiting =
          prompt.kind !== "unknown" ||
          /hit Enter to use|Space: select|↑\/↓ to navigate|Yes \/ ○ No|\[Y\/n\]|│\s*[●◻◼]/im.test(
            block,
          );
        if (!awaiting) {
          if (!progressWaited && (sends >= opts.progressAfterSends || (sends > 0 && progressRe.test(screen)))) {
            progressWaited = true;
            const waited = adopt(
              await client.call("wait_for", {
                sessionId,
                substring: opts.donePattern,
                timeoutMs: WAIT_TIMEOUT_MS,
              }),
            );
            if (!waited.ok) fail(`wait_for failed: ${JSON.stringify(waited.error)}`);
            env = waited;
            idlePolls = 0;
            continue;
          }
          // Startup, transient blank frames, and final trailing output: cheap deltaSince reads.
          idlePolls++;
          if (idlePolls > 10) fail("timed out waiting for a prompt or exit");
          await sleep(600);
          env = await readDelta();
          continue;
        }
        const sameScreen = lastSeq === lastUnknownSeq;
        unknownStreak = sameScreen ? unknownStreak + 1 : 1;
        lastUnknownSeq = lastSeq;
        if (unknownStreak > 6) fail(`>6 consecutive unknown prompts without state change`);
        sendParams = { keys: ["enter"] };
        path = "unknown:enter";
      }

      // Decide from this send's settled screen+prompt; no immediate re-read.
      const sent = adopt(await client.call("send", { sessionId, ...sendParams }));
      if (!sent.ok) {
        // Semantic translation may reject a mis-detected prompt; retry next loop from screen.
        paths.push(`${path}:rejected:${(sent.error as Env)?.code}`);
      } else {
        paths.push(path);
      }
      sends++;
      idlePolls = 0;
      env = sent;
      await sleep(100);
    }
  } catch (err) {
    console.log(`[${opts.label}] screen tail on error:\n${lastScreen.slice(-3000)}`);
    throw err;
  }

  if (!final) {
    final = await readDelta();
    lastScreen = ((final.screen as string[]) ?? []).join("\n");
    fail("drive loop ended without an exited session");
  }
  const screen = ((final.screen as string[]) ?? []).join("\n");
  return {
    final,
    finalScreenChars: screen.length,
    screenTail: screen.slice(-1200),
    paths,
    sends,
    reads: client.stats.reads - before.reads,
    envelopeChars: client.stats.envelopeChars - before.envelopeChars,
    wallMs: Date.now() - startedAt,
  };
}

let appDir = "";

test(
  "journey 1 (stdio): sv create with Tailwind add-on",
  async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pty-drive-j1-"));
    const startedAt = Date.now();
    const start = await client.call("start", {
      command: "bunx",
      args: ["sv", "create"],
      cwd: tmp,
    });
    expect(start.ok, `start failed: ${JSON.stringify(start.error)}`).toBe(true);
    const sessionId = start.sessionId as string;
    let result: DriveResult | null = null;
    try {
      result = await driveToExit(sessionId, {
        label: "JOURNEY1",
        textAnswer: "journey-app",
        tailwind: true,
        donePattern: "You're all set",
        progressAfterSends: 7,
      });
      expect(result.final.state, `JOURNEY1 state: ${result.screenTail}`).toBe("exited");
      expect(result.final.exitCode, `JOURNEY1 exitCode: ${result.screenTail}`).toBe(0);
      expect(result.sends).toBeLessThanOrEqual(25);
      expect(result.reads).toBeLessThanOrEqual(MAX_JOURNEY_READS);
      expect(result.envelopeChars).toBeLessThan(ENVELOPE_CEILINGS.j1);
      expect(
        result.paths.some((p) => p.startsWith("semantic:choose:")),
        `JOURNEY1 lacked semantic choose: ${JSON.stringify(result.paths)}`,
      ).toBe(true);
      expect(
        result.paths.some((p) => p.startsWith("semantic:text:")),
        `JOURNEY1 lacked semantic answerText: ${JSON.stringify(result.paths)}`,
      ).toBe(true);
      // Multiselect cursorIndex is null live, so Tailwind toggle uses the
      // explicitly recorded raw fallback path rather than a faked semantic toggle.
      expect(
        result.paths.some((p) => p === "j1:raw-down4-space-tailwind"),
        `JOURNEY1 lacked raw-fallback-with-null-cursor multiselect path: ${JSON.stringify(result.paths)}`,
      ).toBe(true);

      appDir = join(tmp, "journey-app");
      expect(existsSync(join(appDir, "package.json")), `${appDir}/package.json missing`).toBe(true);
      expect(existsSync(join(appDir, "src")), `${appDir}/src missing`).toBe(true);
      expect(
        existsSync(join(appDir, "vite.config.ts")) ||
          existsSync(join(appDir, "vite.config.js")) ||
          existsSync(join(appDir, "vite.config.mjs")),
        `vite.config.* missing in ${appDir}`,
      ).toBe(true);
      const pkg = readFileSync(join(appDir, "package.json"), "utf8");
      expect(pkg, "tailwindcss must be installed by the Tailwind add-on").toContain("tailwindcss");
      console.log(
        `JOURNEY1 sends=${result.sends} reads=${result.reads} envelopeChars=${result.envelopeChars} finalScreenChars=${result.finalScreenChars} wallMs=${Date.now() - startedAt} paths=${JSON.stringify(result.paths)}`,
      );
    } finally {
      try {
        await client.call("kill", { sessionId, signal: "KILL", graceMs: 0 });
      } catch {
        // already exited
      }
    }
  },
  600_000,
);

test(
  "journey 2 (stdio): shadcn-svelte init then add accordion + alert",
  async () => {
    expect(appDir, "Journey 1 must create journey-app first").toBeTruthy();
    const pkg = readFileSync(join(appDir, "package.json"), "utf8");
    expect(pkg, "journey-app/package.json lacks tailwindcss (Journey 1 Tailwind toggle failed)").toContain(
      "tailwindcss",
    );

    // init: select + text + confirm drives only (shadcn-svelte 1.8.2 has no component multiselect).
    const initStart = await client.call("start", {
      command: "bunx",
      args: ["shadcn-svelte@latest", "init"],
      cwd: appDir,
    });
    expect(initStart.ok, `init start failed: ${JSON.stringify(initStart.error)}`).toBe(true);
    const initId = initStart.sessionId as string;
    let initResult: DriveResult | null = null;
    const initAt = Date.now();
    try {
      initResult = await driveToExit(initId, {
        label: "JOURNEY2-init",
        textAnswer: "", // accept all CSS/alias defaults
        donePattern: "Success! Project initialization completed",
        progressAfterSends: 9,
      });
      expect(initResult.final.state, `init state: ${initResult.screenTail}`).toBe("exited");
      expect(initResult.final.exitCode, `init exitCode: ${initResult.screenTail}`).toBe(0);
      expect(initResult.reads).toBeLessThanOrEqual(MAX_JOURNEY_READS);
      expect(initResult.envelopeChars).toBeLessThan(ENVELOPE_CEILINGS.init);
      expect(
        initResult.paths.some((p) => p.startsWith("semantic:")),
        `JOURNEY2-init lacked semantic paths: ${JSON.stringify(initResult.paths)}`,
      ).toBe(true);
      expect(existsSync(join(appDir, "components.json")), "components.json missing").toBe(true);
      console.log(
        `JOURNEY2-init sends=${initResult.sends} reads=${initResult.reads} envelopeChars=${initResult.envelopeChars} finalScreenChars=${initResult.finalScreenChars} wallMs=${Date.now() - initAt} paths=${JSON.stringify(initResult.paths)}`,
      );
    } finally {
      try {
        await client.call("kill", { sessionId: initId, signal: "KILL", graceMs: 0 });
      } catch {
        // already exited
      }
    }

    // add: component multiselect toggles accordion + alert.
    const addStart = await client.call("start", {
      command: "bunx",
      args: ["shadcn-svelte@latest", "add"],
      cwd: appDir,
    });
    expect(addStart.ok, `add start failed: ${JSON.stringify(addStart.error)}`).toBe(true);
    const addId = addStart.sessionId as string;
    let addResult: DriveResult | null = null;
    const addAt = Date.now();
    try {
      addResult = await driveToExit(addId, {
        label: "JOURNEY2-add",
        components: ["accordion", "alert"],
        donePattern: "Success! Components added",
        progressAfterSends: 3,
      });
      expect(addResult.final.state, `add state: ${addResult.screenTail}`).toBe("exited");
      expect(addResult.final.exitCode, `add exitCode: ${addResult.screenTail}`).toBe(0);
      expect(addResult.reads).toBeLessThanOrEqual(MAX_JOURNEY_READS);
      expect(addResult.envelopeChars).toBeLessThan(ENVELOPE_CEILINGS.add);
      expect(
        addResult.paths.some((p) => p.startsWith("semantic:")),
        `JOURNEY2-add lacked semantic paths: ${JSON.stringify(addResult.paths)}`,
      ).toBe(true);
      // Multiselect cursorIndex is null live; assert the raw-fallback path name.
      expect(
        addResult.paths.some((p) => p.startsWith("j2:raw-toggle-components:")),
        `JOURNEY2-add lacked raw-fallback-with-null-cursor multiselect path: ${JSON.stringify(addResult.paths)}`,
      ).toBe(true);
      expect(
        existsSync(join(appDir, "src/lib/components/ui/accordion")),
        "src/lib/components/ui/accordion missing",
      ).toBe(true);
      expect(
        existsSync(join(appDir, "src/lib/components/ui/alert")),
        "src/lib/components/ui/alert missing",
      ).toBe(true);
      console.log(
        `JOURNEY2-add sends=${addResult.sends} reads=${addResult.reads} envelopeChars=${addResult.envelopeChars} finalScreenChars=${addResult.finalScreenChars} wallMs=${Date.now() - addAt} paths=${JSON.stringify(addResult.paths)}`,
      );
    } finally {
      try {
        await client.call("kill", { sessionId: addId, signal: "KILL", graceMs: 0 });
      } catch {
        // already exited
      }
    }
  },
  600_000,
);

test("failure mode: nonexistent command maps to spawn-failed with no session", async () => {
  const before = await client.call("list");
  const r = await client.call("start", { command: "pty-drive-journey-no-such-command-xyz" });
  expect(r.ok).toBe(false);
  expect(r.error?.code).toBe("spawn-failed");
  expect(r.sessionId).toBeUndefined();
  const after = await client.call("list");
  expect((after.sessions as Env[]).length).toBe((before.sessions as Env[]).length);
});

test("failure mode: bash exit 3 fixture yields wait_for matched:false, exited, exitCode 3", async () => {
  const start = await client.call("start", {
    command: "bash",
    args: ["-c", "echo fixture-ready; exit 3"],
  });
  expect(start.ok).toBe(true);
  const sessionId = start.sessionId as string;
  try {
    const ready = await client.call("wait_for", {
      sessionId,
      substring: "fixture-ready",
      timeoutMs: 3000,
    });
    expect(ready.matched).toBe(true);
    const miss = await client.call("wait_for", {
      sessionId,
      substring: "NEVER_APPEARS_JOURNEY_XYZ",
      timeoutMs: 500,
    });
    expect(miss.ok).toBe(true);
    expect(miss.matched).toBe(false);
    expect(miss.state).toBe("exited");
    expect(miss.exitCode).toBe(3);
  } finally {
    await client.call("kill", { sessionId, signal: "KILL", graceMs: 0 });
  }
});

test("failure mode: wait_for timeout on sleep stays alive, then kill", async () => {
  const start = await client.call("start", { command: "sleep", args: ["30"] });
  expect(start.ok).toBe(true);
  const sessionId = start.sessionId as string;
  try {
    const miss = await client.call("wait_for", {
      sessionId,
      substring: "NEVER_APPEARS_JOURNEY_XYZ",
      timeoutMs: 250,
      pollMs: 25,
    });
    expect(miss.ok).toBe(true);
    expect(miss.matched).toBe(false);
    expect(["running", "idle"]).toContain(miss.state);
    const killed = await client.call("kill", { sessionId });
    expect(killed.ok).toBe(true);
    expect(killed.state).toBe("killed");
  } finally {
    try {
      await client.call("kill", { sessionId, signal: "KILL", graceMs: 0 });
    } catch {
      // already killed
    }
  }
});
