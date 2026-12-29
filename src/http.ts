#!/usr/bin/env bun
import { HttpTransport } from "@tmcp/transport-http";
import { createServer } from "./index";
import { loadConfig, SessionManager } from "./pty";

export interface HttpServerOptions {
  manager?: SessionManager;
  token?: string;
  host?: string;
  port?: number;
}

export interface HttpServerHandle {
  server: ReturnType<typeof Bun.serve>;
  transport: HttpTransport;
  manager: SessionManager;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "::ffff:127.0.0.1"]);

function isLoopback(host: string): boolean {
  return LOOPBACK.has(host.toLowerCase());
}

export function parsePort(raw: string | undefined, fallback = 7331): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw.trim());
  if (Number.isSafeInteger(n) && n >= 0 && n <= 65535) return n;
  console.error(
    `pty-drive: invalid PORT=${JSON.stringify(raw)} (expected integer 0..65535); using default ${fallback}`,
  );
  return fallback;
}

// Reject Host headers that do not match the bound host:port (DNS rebinding guard).
function hostAllowed(rawHost: string | null, boundHost: string, boundPort: number): boolean {
  if (!rawHost || rawHost.length > 255 || /\s/.test(rawHost)) return false;
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(rawHost) ?? /^([^:\s]+)(?::(\d+))?$/.exec(rawHost);
  if (!m) return false;
  const hostname = m[1].toLowerCase();
  if (m[2] !== undefined && Number(m[2]) !== boundPort) return false;
  const target = boundHost.toLowerCase();
  // Wildcard binds (Docker healthcheck reaches 127.0.0.1:PORT from inside the
  // container) accept any Host with the matching port; non-loopback binds require a token.
  if (target === "0.0.0.0" || target === "::" || target === "[::]") return true;
  return isLoopback(hostname) && isLoopback(target) ? true : hostname === target;
}

// Avoid an early length-dependent return on the secret itself.
function tokenEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function authorized(req: Request, token: string): boolean {
  const auth = req.headers.get("authorization");
  if (!auth) return false;
  const match = /^Bearer (.*)$/i.exec(auth);
  return match !== null && tokenEquals(match[1], token);
}

export function createHttpServer(opts: HttpServerOptions = {}): HttpServerHandle {
  const host = opts.host ?? process.env.HOST ?? "127.0.0.1";
  const port = opts.port ?? parsePort(process.env.PORT);
  const token = opts.token ?? process.env.PTY_DRIVE_TOKEN ?? "";

  if (!isLoopback(host) && !token) {
    throw new Error("refusing non-loopback bind without token");
  }

  const manager = opts.manager ?? new SessionManager(loadConfig());
  const transport = new HttpTransport(createServer(manager), {
    path: "/mcp",
    allowedOrigins: [],
  });

  const server = Bun.serve({
    hostname: host,
    port,
    async fetch(req) {
      if (!hostAllowed(req.headers.get("host"), host, server.port ?? port)) {
        return Response.json({ error: "invalid host" }, { status: 421 });
      }
      const path = new URL(req.url).pathname;
      if (path === "/health" && req.method === "GET") {
        return Response.json({ ok: true });
      }
      if (path === "/mcp") {
        if (token && !authorized(req, token)) {
          return Response.json({ error: "unauthorized" }, { status: 401 });
        }
        return (await transport.respond(req)) ?? new Response("Not Found", { status: 404 });
      }
      return new Response("Not Found", { status: 404 });
    },
  });

  return { server, transport, manager };
}

if (import.meta.main) {
  try {
    const { manager, transport } = createHttpServer();
    manager.startReaper();
    const shutdown = () => {
      manager.stopReaper();
      void transport.close();
      process.exit(0);
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  } catch (err) {
    console.error(`pty-drive: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
