// S3 bake-off: @xterm/headless (candidate A) vs naive strip baseline (candidate B)
// over recorded fixtures from S1/S2. Measures final grid content + output size.
import { Terminal } from "@xterm/headless";
import { readFileSync } from "node:fs";

const fixtures = ["s1", "s2", "s2add"];
const strip = (s: string) =>
  s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\x1b\][^\x07]*\x07/g, "").replace(/\r/g, "\n");

for (const name of fixtures) {
  const raw = readFileSync(`spikes/out/${name}.raw`, "utf8");
  const term = new Terminal({ cols: 100, rows: 30, allowProposedApi: true });
  const t0 = performance.now();
  await new Promise<void>((res) => term.write(raw, res));
  const ms = (performance.now() - t0).toFixed(1);
  const lines: string[] = [];
  const buf = term.buffer.active;
  for (let i = 0; i < buf.length; i++) {
    const l = buf.getLine(i)?.translateToString(true) ?? "";
    lines.push(l);
  }
  const grid = lines.join("\n");
  const bLines = strip(raw).split("\n").filter((l) => l.trim() !== "");
  console.log(
    JSON.stringify({
      fixture: name,
      bytes: raw.length,
      xtermMs: Number(ms),
      xtermChars: grid.length,
      xtermLastNonEmpty: lines.filter((l) => l.trim()).slice(-3),
      stripLines: bLines.length,
      stripChars: strip(raw).length,
    }),
  );
}
