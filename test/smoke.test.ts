import { test, expect } from "bun:test";

function rpc(id: number, method: string, params: Record<string, unknown> = {}): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

test("stdio smoke: initialize, tools/list, pty_drive list", async () => {
  const proc = Bun.spawn(["bun", "src/index.ts"], {
    cwd: import.meta.dir + "/..",
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  proc.stdin.write(
    [
      rpc(1, "initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "smoke", version: "0" },
      }),
      rpc(2, "tools/list"),
      rpc(3, "tools/call", {
        name: "pty_drive",
        arguments: { action: "list" },
      }),
    ].join("\n") + "\n",
  );
  await proc.stdin.end();
  const out = (await new Response(proc.stdout).text()).trim();
  const err = await new Response(proc.stderr).text();
  await proc.exited;
  expect(proc.exitCode).toBe(0);
  expect(err).toBe("");

  const res = new Map<number, any>();
  for (const line of out.split("\n")) {
    if (line.trim()) {
      const msg = JSON.parse(line);
      res.set(msg.id, msg);
    }
  }

  expect(res.get(1)?.result?.serverInfo?.name).toBe("pty-drive");
  expect(res.get(1)?.result?.serverInfo?.version).toBe("0.1.0");
  const instructions: string = res.get(1)?.result?.instructions ?? "";
  for (const kw of [
    "flag",
    "secret",
    "destructive",
    "wait_for",
    "screen",
    "deltaSince",
    "sessionId",
    "kill",
    "250ms",
  ]) {
    expect(instructions.toLowerCase()).toContain(kw.toLowerCase());
  }
  expect(res.get(2)?.result?.tools?.map((t: any) => t.name)).toContain("pty_drive");
  const text = res.get(3)?.result?.content?.[0]?.text;
  expect(JSON.parse(text)).toEqual({ ok: true, action: "list", sessions: [] });
});
