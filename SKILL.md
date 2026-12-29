---
name: pty-drive
description: Drive interactive CLI tools, wizard prompts, and TUI prompts through a real PTY when no CLI flag path exists. Use for bunx sv create, shadcn-svelte init (bunx shadcn-svelte@latest init), and other interactive command line tools.
---

# pty-drive

One MCP tool, `pty_drive`, drives real terminal sessions. Seven actions: `start`, `send`, `read`, `wait_for`, `resize`, `kill`, `list`.

## 1. Take the lowest rung

Check the CLI's documented flags and env vars first. Use pty-drive only when no flag path answers the prompts in front of you. Run one session per task; finish or kill it before starting another.

## 2. Run the send then read loop

The returned `screen` and `prompt` are ground truth. Never assume a key landed. The send result already carries the settled screen and prompt — decide your next send from it; don't re-read.

Worked example: `bunx sv create` in a temp directory.

```sh
mkdir -p /tmp/opencode/sv-demo
```

```json
{"action":"start","command":"bunx","args":["sv","create"],"cwd":"/tmp/opencode/sv-demo","cols":80,"rows":24}
```

Result carries `sessionId` (`pty_` plus 16 hex chars), `seq`, `cols`, `rows`, and `state`. Use that `sessionId` in every call below.

Read to see the first question, then answer the text prompt:

```json
{"action":"read","sessionId":"pty_0123456789abcdef"}
{"action":"send","sessionId":"pty_0123456789abcdef","answerText":"demo-app"}
```

From here on, pass `deltaSince` with the `seq` from the prior result on each `read`.

A select prompt appears (0-based `options` with labels and `cursorIndex`). Answer by index or by raw keys:

```json
{"action":"send","sessionId":"pty_0123456789abcdef","choose":0}
{"action":"send","sessionId":"pty_0123456789abcdef","keys":["down","enter"]}
```

Use `toggle` with an array of indexes for multiselect, then read again. Toggling an add-on can open a nested prompt. For an install step with no prompt, wait on the done line:

```json
{"action":"wait_for","sessionId":"pty_0123456789abcdef","substring":"You're all set!","timeoutMs":60000}
```

`matched: true` returns the `seq` of the matching chunk. `matched: false` on timeout is a normal result, not an error. Check `read` for `state` and `exitCode`, then verify files on disk (`package.json`, `src/`, `vite.config.ts`). A wizard can exit 0 having written nothing.

Clean up:

```json
{"action":"kill","sessionId":"pty_0123456789abcdef"}
```

## 3. Semantic answers

`prompt.kind` is `select`, `multiselect`, `confirm`, `text`, or `unknown`; clack ◆ and survey `?`-style (`gh`) select/text prompts are detected. The server translates semantic modes into keystrokes:

| Mode | Use |
| --- | --- |
| `choose: n` | 0-based option index for `select`. |
| `toggle: [n, ...]` | 0-based option indexes for `multiselect`; toggles then Enter. |
| `confirm: true/false` | Yes or no on a confirm prompt. |
| `answerText: "s"` | Literal text plus Enter for a text prompt. |

Out-of-range indexes return `no-such-option` with the current `prompt` attached. A semantic mode on `unknown` or the wrong kind returns `no-prompt` and sends nothing. When detection is unsure, use named keys.

Survey-style (`gh`) text inputs may swallow the first Enter; semantic `answerText` already sends CR twice for them, while named-key users should re-send `enter` once if the prompt is unchanged after sending.

## 4. Key summary

| Group | Names |
| --- | --- |
| Move | `up`, `down`, `left`, `right`, `home`, `end`, `pageup`, `pagedown` |
| Edit | `backspace`, `delete`, `insert`, `tab`, `shift+tab`, `space`, `enter`, `escape` |
| Control | `ctrl+a` to `ctrl+z`, `ctrl+[`, `ctrl+]`, `ctrl+\`, `ctrl+^`, `ctrl+_`, `f1` to `f12` |
| Escape hatch | `raw` with an escape string, max 4096 chars, only when no named key works |

`keys` applies up to 32 named keys in array order. `text` sends literal UTF-8 with no auto-enter; add `enter: true` or the `enter` key. `secret` is legal only with `text`.

## 5. Rules that do not bend

- Secrets: never send a secret unattended. Use `secret: true` only with a human present at the prompt, and hand password prompts to the human.
- Destructive confirms: when a confirm question implies deletion, publication, or overwrite, stop and ask the human before answering.
- Verify by artifact: check files, build output, or served pages, not exit code alone.
- Idle is a heuristic: `state: idle` means no bytes for 250 ms, not that input is wanted. Pair it with `wait_for` on expected text.
- Share deliberately: any connected client can read or drive a `sessionId`. Do not put two agents on one session unless keystroke sharing is the intent.

## 6. Keep token cost low

- Prefer `screen` over `rawTail`. Ask for `raw: true` only to debug escape-level behaviour. Scrolled-off output is not in the default screen; use `read` with `history: true` for retained scrollback (up to 1000 lines, token-expensive, opt-in).
- The send result already carries the settled screen and prompt — decide your next send from it; don't re-read.
- During installs/long output, wait_for the done line instead of polling read; each read costs a full screen.
- Pass `deltaSince` on reads; unchanged returns a minimal envelope.
- Keep grids small. The default 80 by 24 keeps read lines short.

## 7. Cleanup

Kill every session you start. An exited session whose grandchildren still hold the PTY stays open to input; kill it when done, and try `resize` then `kill` if a panel stays stuck. Sessions live in server memory and die when the server restarts.
