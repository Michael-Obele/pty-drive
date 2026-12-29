import { afterEach, describe, expect, test } from "bun:test";
import { createHttpServer, parsePort, type HttpServerHandle } from "../src/http";

const handles: HttpServerHandle[] = [];

function start(opts: Parameters<typeof createHttpServer>[0] = {}): {
  handle: HttpServerHandle;
  base: string;
} {
  const handle = createHttpServer({ port: 0, host: "127.0.0.1", ...opts });
  handles.push(handle);
  return { handle, base: `http://127.0.0.1:${handle.server.port}` };
}

async function rpc(
  base: string,
  message: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{
  status: number;
  body: Record<string, any> | null;
  sessionId: string | null;
}> {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(message),
  });
  const text = await res.text();
  const data = text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice(6));
  let body: Record<string, any> | null = null;
  if (text.trim().startsWith("{")) body = JSON.parse(text);
  else if (data.length) body = JSON.parse(data[data.length - 1]);
  return { status: res.status, body, sessionId: res.headers.get("mcp-session-id") };
}

function initialize(protocolVersion = "2025-03-26") {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "http-test", version: "0.0.0" },
    },
  };
}

function toolResult(rpcBody: Record<string, any> | null): Record<string, any> {
  expect(rpcBody?.result?.content?.[0]?.type).toBe("text");
  return JSON.parse(rpcBody!.result.content[0].text);
}

afterEach(async () => {
  while (handles.length) {
    const handle = handles.pop()!;
    await Promise.all(
      handle.manager
        .list()
        .map((s) => handle.manager.kill(s.id, "KILL", 0).catch(() => {})),
    );
    handle.manager.stopReaper();
    await handle.transport.close();
    handle.server.stop(true);
  }
});

describe("http entry", () => {
  test("GET /health returns 200 {ok:true} without auth; unknown path 404", async () => {
    const { base } = start({ token: "secret-token" });
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });
    expect((await fetch(`${base}/other`)).status).toBe(404);
  });

  test("MCP initialize over HTTP returns serverInfo and instructions", async () => {
    const { base } = start();
    const init = await rpc(base, initialize());
    expect(init.status).toBe(200);
    expect(init.body?.error).toBeUndefined();
    expect(init.body?.result?.serverInfo?.name).toBe("pty-drive");
    expect(init.body?.result?.instructions).toContain("flag");
    expect(init.body?.result?.instructions).toContain("secret");
    expect(init.body?.result?.instructions.toLowerCase()).toContain("destructive");
    expect(init.sessionId).toBeTruthy();

    const list = await rpc(
      base,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { "mcp-session-id": init.sessionId! },
    );
    expect(list.status).toBe(200);
    expect(list.body?.result?.tools?.map((t: any) => t.name)).toContain("pty_drive");
  });

  test("token gates /mcp before any tool call", async () => {
    const { base } = start({ token: "s3cr3t" });
    const missing = await rpc(base, initialize());
    expect(missing.status).toBe(401);
    expect(missing.body).toEqual({ error: "unauthorized" });

    const wrong = await rpc(base, initialize(), {
      authorization: "Bearer wrong",
    });
    expect(wrong.status).toBe(401);
    expect(wrong.body).toEqual({ error: "unauthorized" });

    const ok = await rpc(base, initialize(), {
      authorization: "Bearer s3cr3t",
    });
    expect(ok.status).toBe(200);
    expect(ok.body?.result?.serverInfo?.name).toBe("pty-drive");
  });

  test("non-loopback host without token throws", () => {
    expect(() => createHttpServer({ host: "0.0.0.0", port: 0, token: "" })).toThrow(
      "refusing non-loopback bind without token",
    );
  });

  test("two HTTP clients share one SessionManager", async () => {
    const { handle, base } = start();
    const initA = await rpc(base, initialize());
    const initB = await rpc(base, initialize());
    expect(initA.sessionId).toBeTruthy();
    expect(initB.sessionId).toBeTruthy();
    expect(initA.sessionId).not.toBe(initB.sessionId);

    const headersA = { "mcp-session-id": initA.sessionId! };
    const headersB = { "mcp-session-id": initB.sessionId! };

    const started = await rpc(
      base,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "pty_drive",
          arguments: { action: "start", command: "sleep", args: ["30"] },
        },
      },
      headersA,
    );
    expect(started.status).toBe(200);
    const startEnvelope = toolResult(started.body);
    expect(startEnvelope.ok).toBe(true);
    expect(startEnvelope.sessionId).toMatch(/^pty_[0-9a-f]{16}$/);

    const listed = await rpc(
      base,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "pty_drive", arguments: { action: "list" } },
      },
      headersB,
    );
    expect(listed.status).toBe(200);
    const listEnvelope = toolResult(listed.body);
    expect(listEnvelope.ok).toBe(true);
    expect(listEnvelope.sessions).toHaveLength(1);
    expect(listEnvelope.sessions[0].sessionId).toBe(startEnvelope.sessionId);
    expect(handle.manager.list()).toHaveLength(1);
  });

  test("Host header must match bound host:port (DNS rebinding guard, M9 I6)", async () => {
    const { base } = start();
    const port = Number(new URL(base).port);
    const ok = await rpc(base, initialize(), { host: `127.0.0.1:${port}` });
    expect(ok.status).toBe(200);
    const alias = await rpc(base, initialize(), { host: `localhost:${port}` });
    expect(alias.status).toBe(200);
    const noPort = await rpc(base, initialize(), { host: "127.0.0.1" });
    expect(noPort.status).toBe(200);

    for (const bad of ["evil.example", `evil.example:${port}`, `127.0.0.1:${port + 1}`]) {
      const res = await rpc(base, initialize(), { host: bad });
      expect(res.status, `Host ${bad} must be rejected`).toBe(421);
      expect(res.body).toEqual({ error: "invalid host" });
    }
    const healthBad = await fetch(`${base}/health`, { headers: { host: "evil.example" } });
    expect(healthBad.status).toBe(421);

    // Wildcard bind (Docker HOST=0.0.0.0) still accepts container-local healthcheck Host.
    const { base: wildBase } = start({ host: "0.0.0.0", token: "tok" });
    const wildPort = Number(new URL(wildBase).port);
    const wildHealth = await fetch(`${wildBase}/health`, {
      headers: { host: `127.0.0.1:${wildPort}` },
    });
    expect(wildHealth.status).toBe(200);
    const wildBadPort = await fetch(`${wildBase}/health`, {
      headers: { host: `evil.example:${wildPort + 1}` },
    });
    expect(wildBadPort.status).toBe(421);
  });

  test("parsePort warns once on invalid PORT and falls back", () => {
    const orig = console.error;
    const warns: string[] = [];
    console.error = (...args: unknown[]) => warns.push(args.join(" "));
    try {
      expect(parsePort("abc")).toBe(7331);
      expect(parsePort("70000")).toBe(7331);
      expect(parsePort("1234")).toBe(1234);
      expect(warns.length).toBe(2);
      expect(warns[0]).toContain("invalid PORT");
    } finally {
      console.error = orig;
    }
  });
});
