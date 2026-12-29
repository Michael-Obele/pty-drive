// Spike driver: spawns a command under Bun.Terminal, plays a fixed send script,
// logs every step, saves raw bytes for the S3 fixture. Usage:
//   bun spikes/drive.ts <label> <cwd> <timeoutSec> -- <cmd...>
// Steps are edited per spike below.
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [label, cwdArg, timeoutArg, , ...cmd] = process.argv.slice(2);
const timeoutSec = Number(timeoutArg ?? 180);
const cwd = cwdArg && cwdArg !== "-"
  ? cwdArg
  : mkdtempSync(join(tmpdir(), `pty-${label}-`));
mkdirSync("spikes/out", { recursive: true });

const strip = (s: string) =>
  s
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/\x1b\][^\x07]*\x07/g, "")
    .replace(/\x1b[()][0-9A-B]/g, "")
    .replace(/\r/g, "\n");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Step = { wait?: RegExp; send?: string; label: string; idleMs?: number };
const steps: Step[] = label === "s2add"
  ? [
      { wait: /select.*component|components/i, idleMs: 1000, send: " ", label: "toggle component 1" },
      { idleMs: 1000, send: "\x1b[B ", label: "down + toggle component 2" },
      { idleMs: 1000, send: "\r", label: "confirm add" },
      { idleMs: 1500, send: "\r", label: "overwrite/default accept" },
      { idleMs: 1500, send: "\r", label: "accept next default" },
    ]
  : label === "s1tw"
  ? [
      { wait: /project name|where.*creat|name/i, idleMs: 600, send: "spike-tw\r", label: "project name" },
      { idleMs: 1200, send: "\r", label: "template default" },
      { idleMs: 1200, send: "\r", label: "typescript default" },
      { idleMs: 1200, send: "\x1b[B\x1b[B\x1b[B\x1b[B ", label: "addons: down x4 space (Tailwind, 5th item)" },
      { idleMs: 1200, send: "\r", label: "addons confirm" },
      { idleMs: 1500, send: "\r", label: "vitest usage default" },
      { idleMs: 1500, send: "\r", label: "package manager default" },
      { idleMs: 1500, send: "\r", label: "extra default accept" },
      { idleMs: 1500, send: "\r", label: "extra default accept 2" },
    ]
  : label === "s2"
  ? [
      { wait: /preset|continue/i, idleMs: 1000, send: "\r", label: "preset: accept default (pre-configured list)" },
      { idleMs: 1500, send: "\r", label: "accept next default" },
      { idleMs: 1500, send: "\r", label: "accept next default 2" },
      { idleMs: 1500, send: "\r", label: "accept next default 3" },
      { idleMs: 1500, send: "\r", label: "accept next default 4" },
      { idleMs: 1500, send: "\r", label: "accept next default 5" },
      { idleMs: 1500, send: "\r", label: "accept next default 6" },
      { idleMs: 1500, send: "\r", label: "accept next default 7" },
      { idleMs: 1500, send: "\r", label: "css overwrite confirm (Yes)" },
      { idleMs: 1500, send: "\r", label: "accept next default 8" },
    ]
  : [
      { wait: /project name|where.*creat|name/i, idleMs: 600, send: "spike-app\r", label: "project name" },
      { idleMs: 1200, send: "\r", label: "template default" },
      { idleMs: 1200, send: "\r", label: "select/default 2" },
      { idleMs: 1200, send: "\r", label: "select/default 3" },
      { idleMs: 1200, send: "\r", label: "select/default 4" },
      { idleMs: 1200, send: "\r", label: "select/default 5" },
      { idleMs: 1200, send: "\r", label: "select/default 6" },
      { idleMs: 1200, send: "\r", label: "select/default 7" },
    ];

let raw = "";
let lastByteAt = Date.now();
let sends = 0;
let maxHang = 0;
const started = Date.now();
const log: string[] = [];
const say = (m: string) => {
  const line = `[${((Date.now() - started) / 1000).toFixed(1)}s] ${m}`;
  log.push(line);
  console.log(line);
};

const proc = Bun.spawn(cmd, {
  cwd,
  terminal: {
    cols: 100,
    rows: 30,
    data(_t, data) {
      const now = Date.now();
      maxHang = Math.max(maxHang, now - lastByteAt);
      lastByteAt = now;
      raw += new TextDecoder().decode(data);
    },
  },
});
say(`spawned ${cmd.join(" ")} pid=${proc.pid} cwd=${cwd}`);

const deadline = started + timeoutSec * 1000;
let exited = false;
proc.exited.then((code) => {
  exited = true;
  say(`EXITED code=${code} signal=${proc.signalCode}`);
});

async function waitFor(re: RegExp | undefined, idleMs: number, label: string) {
  const t0 = Date.now();
  while (Date.now() < deadline && !exited) {
    const text = strip(raw);
    if (re && re.test(text.slice(-4000))) return true;
    if (!re && Date.now() - lastByteAt >= idleMs && Date.now() - t0 > 800) return true;
    if (re && Date.now() - t0 > 20000) {
      say(`wait timeout for ${label}; tail:\n${text.slice(-1200)}`);
      return false;
    }
    await sleep(120);
  }
  return false;
}

for (const step of steps) {
  if (exited || Date.now() > deadline) break;
  const ok = await waitFor(step.wait, step.idleMs ?? 1000, step.label);
  if (exited) break;
  if (step.send) {
    say(`SEND ${step.label}: ${JSON.stringify(step.send)} (matched=${ok})`);
    proc.terminal?.write(step.send);
    sends++;
  }
  await sleep(300);
}

while (!exited && Date.now() < deadline) await sleep(250);
if (!exited) {
  say("TIMEOUT: killing");
  proc.kill("SIGKILL");
}
const code = await proc.exited;
proc.terminal?.close();

writeFileSync(`spikes/out/${label}.raw`, raw);
writeFileSync(`spikes/out/${label}.log`, log.join("\n") + "\n---TAIL---\n" + strip(raw).slice(-6000));
say(`DONE sends=${sends} maxHangMs=${Math.max(0, maxHang - 500)} exitCode=${code} bytes=${raw.length}`);
console.log("TAIL:\n" + strip(raw).slice(-2500));
