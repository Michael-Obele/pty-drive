# pty-drive

pty-drive is an MCP server that lets agents drive interactive CLIs through a real pseudo-terminal (PTY).

Most scaffolding wizards have no complete flag path. Agents end up guessing `--yes`, piping keystrokes into a pipe that is not a terminal, or handing the task back to a human. pty-drive gives the agent a keyboard: start the command, read the screen, press keys or answer the prompt, read again.

One tool, `pty_drive`, carries seven actions: `start`, `send`, `read`, `wait_for`, `resize`, `kill`, `list`. It runs over stdio for a single client or over HTTP (including Docker) for several agents sharing one server. A bundled `SKILL.md` teaches the send then read loop.

The catch is real. An HTTP server that runs PTY commands is remote code execution for anyone who can reach it, so bind `127.0.0.1` and set `PTY_DRIVE_TOKEN` for any non-loopback bind. Sessions live in server memory and die when the process exits or restarts. Linux and macOS are supported. Windows PTY behaviour is unmeasured and Windows is a documented non-goal.

## Install and run over stdio

Requires [Bun](https://bun.sh). From a clone of this repo:

```sh
bun install
bun src/index.ts
```

`bun src/index.ts` speaks MCP over stdio. stdout carries MCP frames only; diagnostics go to stderr. Exit the client or close stdin to stop the server and end every session.

MCP client config using the local source path:

```json
{
  "mcpServers": {
    "pty-drive": {
      "command": "bun",
      "args": ["/absolute/path/pty-drive/src/index.ts"]
    }
  }
}
```

Replace `/absolute/path/pty-drive` with your clone path. Once the package is published to npm, the client form becomes `"command": "bunx", "args": ["pty-drive"]`. It is not published yet, so use the local path form until the owner publishes.

## HTTP and Docker

### Run the HTTP transport without Docker

```sh
bun src/http.ts
```

The MCP endpoint is `/mcp`. `GET /health` returns `200 {"ok":true}` with no session data, for container health checks.

| Variable | Default | Meaning |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind address. A non-loopback bind without `PTY_DRIVE_TOKEN` refuses to start. |
| `PORT` | `7331` | HTTP port. |
| `PTY_DRIVE_TOKEN` | unset | Optional bearer token. When set, `/mcp` requires `Authorization: Bearer <token>` and returns 401 without it. |

### Run in Docker, step by step

You need Docker running. From a clone of this repo:

**1. Build the image** (once):

```sh
docker build -t pty-drive:local .
```

**2. Generate a token.** Anyone holding this token can run shells through the container, so treat it like a password: generate a long random one with the standard Linux command, and keep it in a password manager or a private file (`chmod 600`), never in git:

```sh
openssl rand -hex 32
```

Every snippet below writes `your-token` where your generated token goes. Never paste a real token into docs, tickets, or commits.

**3. Start the container:**

```sh
docker run -d --name pty-drive --restart unless-stopped \
  -e PTY_DRIVE_TOKEN=your-token \
  -p 127.0.0.1:7331:7331 \
  -v "$HOME:$HOME" \
  -v /:/host \
  pty-drive:local
```

Why these flags: the image binds `HOST=0.0.0.0` inside the container, and pty-drive refuses to start a non-loopback bind without a token (step 2 is required, not optional). Publishing the port as `127.0.0.1:7331:7331` exposes it on your machine's loopback only, so nothing else on your network can reach it. The two `-v` mounts are explained next. First start can take a couple of minutes under Docker Desktop while it shares the filesystem.

**Work anywhere on your system.** A container has its own filesystem by default: host paths do not exist inside it, and starting a session with a host `cwd` fails with `bad-cwd`. The mounts above fix that with no restrictions:

- `-v "$HOME:$HOME"` mounts your home directory at the **same path**. Every project under your home works transparently: start sessions with the exact host path (for example `/home/node/Documents/GitHub/my-app`) and files created or edited appear on the host immediately.
- `-v /:/host` mounts the whole host root at `/host`, for anything outside your home: `/host/tmp/...`, `/host/etc/...`, `/opt/...`. (Host `/tmp` itself cannot be mounted at the same path under Docker Desktop, which only shares configured paths; use `/host/tmp` instead, or add `/tmp` in Docker Desktop → Preferences → Resources → File Sharing.)

Relative `cwd` values also resolve against your home directory and `~/Documents/GitHub` (including a unique suffix match like `.scratch/my-app` under a repo there); ambiguous matches return an error listing candidates instead of guessing.

One warning that matters: with these mounts the token is full read/write access to your filesystem for anyone who holds it. That is the point of the setup, so keep the loopback-only publish above, use a long random token, and never port-forward 7331 to a public interface.

By default, files a session creates live inside the container and vanish when the container is removed. `cwd` and default paths are resolved on the server filesystem — inside the container for Docker HTTP — so host paths will not exist there. To work on host files, mount a workspace when starting the container:

```sh
docker run -d --name pty-drive --restart unless-stopped \
  -e PTY_DRIVE_TOKEN=your-token \
  -p 127.0.0.1:7331:7331 \
  -v "$PWD:/workspace" \
  pty-drive:local
```

Then start sessions with `cwd: "/workspace"`. The container runs as user `bun` (uid 1000), so mind file ownership on the host: files created through the mount are owned by uid 1000 unless you match that uid or adjust ownership on the host.

**4. Verify it is up:**

```sh
curl http://127.0.0.1:7331/health
# {"ok":true}
```

Optional sanity check that auth is on; this should print `401`:

```sh
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:7331/mcp \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}'
```

**5. Point your client at it.** VS Code (`.vscode/mcp.json` in your workspace, or the user config from the Command Palette):

```json
{
  "servers": {
    "pty-drive": {
      "type": "http",
      "url": "http://127.0.0.1:7331/mcp",
      "headers": { "Authorization": "Bearer your-token" }
    }
  }
}
```

OpenCode (global `~/.config/opencode/opencode.json`):

```json
{
  "mcp": {
    "servers": {
      "pty-drive": {
        "type": "remote",
        "url": "http://127.0.0.1:7331/mcp",
        "oauth": false,
        "headers": { "Authorization": "Bearer your-token" }
      }
    }
  }
}
```

Several clients can connect to one container and drive separate sessions in parallel. Sessions live in the container's memory: a container restart ends every session and every `sessionId` with it.

**6. Day to day:**

```sh
docker ps                 # check it is up
docker logs pty-drive     # debug startup or connection problems
docker stop pty-drive     # pause (sessions end)
docker start pty-drive    # resume with the same token
docker rm -f pty-drive    # remove the container (image stays)
```

To rotate the token: generate a new one (step 2), `docker rm -f pty-drive`, start it again with the new value (step 3), and update the `Authorization` header in your client config.

Compose does the build and start in one go. It refuses to start with an empty token, on purpose:

```sh
export PTY_DRIVE_TOKEN=your-token
docker compose -f docker-compose.example.yml up -d --build
```

## The `pty_drive` tool

All calls pass an `action` field. Every action returns one JSON object with `ok`, `action`, and, for session calls, `state` and `seq`. Errors return `ok: false` with `error: {code, message}`.

| Action | What it does |
| --- | --- |
| `start` | Spawn `command` with `args`, optional `cwd`, `env`, `cols`, `rows`, `owner`; returns a `sessionId` of shape `pty_` plus 16 hex characters. |
| `send` | Deliver one answer mode to a session and return the settled screen and `prompt`. |
| `read` | Return `screen`, `cursor`, `prompt`, `state`, `idleMs`, `seq`; `raw: true` adds `rawTail`, `deltaSince` adds `changedSince`. |
| `wait_for` | Poll the screen until `substring` or `regex` matches, or `timeoutMs` expires; `matched` is a normal result, not an error. |
| `resize` | Set `cols` and `rows` for a session (20 to 500 by 5 to 200). |
| `kill` | Send `TERM` then `KILL` after `graceMs` (default 3000), or `KILL` at once. |
| `list` | List sessions with `sessionId`, `command`, `args`, `cwd`, `cols`, `rows`, `state`, `owner`, `createdAtMs`, `idleMs`, `seq`; optional `owner` filter. |

### Send modes

`send` takes exactly one mode per call:

| Mode | Use |
| --- | --- |
| `keys` | Named keys in array order: `up`, `down`, `left`, `right`, `home`, `end`, `pageup`, `pagedown`, `delete`, `insert`, `backspace`, `tab`, `shift+tab`, `enter`, `escape`, `space`, `ctrl+a` to `ctrl+z`, `ctrl+[`, `ctrl+]`, `ctrl+\`, `ctrl+^`, `ctrl+_`, `f1` to `f12`. |
| `text` | Literal UTF-8 text, max 8192 chars. No auto-enter; add `enter: true` or send the `enter` key. |
| `raw` | Raw escape or control string, max 4096 chars. Last resort when no named key fits. |
| `secret` | `secret: true` with `text` only. Never logged or echoed in the result; best-effort redaction in `rawTail`. |
| Semantic | `choose` (0-based select index), `toggle` (0-based multiselect indexes), `confirm` (boolean), `answerText` (text plus Enter). The server translates the answer into keys. |

A detected `prompt` object has `kind` (`select`, `multiselect`, `confirm`, `text`, `unknown`), `question`, `options`, `cursorIndex`, and `default` for confirms. When `kind` is `unknown`, send named keys and read again. Raw keys work with or without prompt detection.

### Token rules

- Prefer `screen` over `rawTail`. `rawTail` includes every redraw and escape sequence; request `raw: true` only when debugging escape-level behaviour. On recorded wizard fixtures, rendered screen text was 0.28 to 0.39 of the raw byte character count.
- Scrolled-off output is not in the default screen; request `history: true` on `read` to include retained scrollback (up to 1000 lines, token-expensive, opt-in). `raw` remains the escape-level option.
- Pass `deltaSince` with the prior `seq`. When no bytes arrived, the result is `unchanged: true` and omits `screen` and `prompt`, so unchanged reads cost almost nothing.
- Keep grids small for prompt wizards. The default is 80 by 24; fewer rows mean fewer lines per read.
- The send result already carries the settled screen and prompt; decide your next send from it, don't re-read. The screen is ground truth; guessing from the keys you sent is how sessions desync.
- During installs/long output, wait_for the done line instead of polling read; each read costs a full screen.
- `state: idle` means no bytes for 250 ms, not that input is wanted. Pair it with `wait_for` on expected prompt text.

### Rules for agents

- Check for a documented CLI flag or env var first. Use pty-drive only when no flag path exists.
- Drive one session per task. Finish or kill it before starting another. One `sessionId` is readable and drivable by any connected client, so do not put two agents on one session by accident.
- Never send a secret unattended. Use `secret: true` only with a human present at the password prompt. Hand pure password prompts to the human.
- When a `confirm` prompt implies deletion, publication, or overwrite, stop and ask the human before answering.
- Verify success by the artifact (files on disk, build output, served page), never by exit code alone. A wizard can exit 0 having written nothing.
- Kill sessions you start, including exited-but-open panels where grandchildren still hold the PTY. Use `resize` then `kill` if a panel stays stuck.

## Limits

| Knob | Default | Environment variable |
| --- | --- | --- |
| Concurrent sessions | 32 | `PTY_DRIVE_MAX_SESSIONS` |
| Raw ring buffer per session | 262144 bytes (256KB) | `PTY_DRIVE_BUFFER_BYTES` |
| Idle TTL for a live session | 600000 ms (10 min) | `PTY_DRIVE_IDLE_TTL_MS` |
| Reaper sweep interval | 30000 ms | `PTY_DRIVE_REAPER_MS` |
| Exited session retention | 60000 ms | `PTY_DRIVE_EXITED_KEEP_MS` |

An unparseable or out-of-range numeric env value falls back to the default and prints one stderr warning at startup.

Other caps: 20 to 500 `cols`, 5 to 200 `rows`, 32 keys per `send`, 128 `args` entries, 64 `env` entries, 8192 chars of `text`, 4096 chars of `raw`, 512 chars of `wait_for` pattern, `wait_for` timeout 250 to 120000 ms (default 10000), poll interval 25 to 1000 ms (default 100), `rawBytes` 0 to 65536 (default 16384). Buffer trimming drops the oldest raw bytes; the rendered screen is unaffected, and `seq` keeps rising.

## Platform scope

Linux and macOS are the supported platforms. Windows PTY behaviour is unmeasured on a Windows host, so Windows is a documented non-goal under OQ2 Branch B. The bundled `SKILL.md` is installed with the package and holds the short working guide for agents.

## License

MIT. See [LICENSE](./LICENSE).
