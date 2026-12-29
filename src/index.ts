#!/usr/bin/env bun
import pkg from "../package.json" with { type: "json" };
import { ValibotJsonSchemaAdapter } from "@tmcp/adapter-valibot";
import { StdioTransport } from "@tmcp/transport-stdio";
import { McpServer } from "tmcp";
import { loadConfig, SessionManager } from "./pty";
import { registerPtyDrive } from "./tool";

/** Usage contract (architecture §9), shared by stdio and HTTP entries. */
export const instructions = [
  "1. Rung ladder: prefer a documented flag or env var for the CLI; use pty-drive only when no flag path exists.",
  "2. One prompt at a time: drive one session per task; finish or kill it before starting another.",
  "3. Send-result loop: the send result already returns the settled screen and detected prompt — decide the next send from it; only read when that prompt is unknown or absent, or after wait_for. During installs, wait_for the done line instead of polling reads; treat the screen and prompt object as ground truth, never assume a key landed.",
  "4. Secrets: never send a secret except with secret:true and a human present at the prompt; password prompts go to the human.",
  "5. Destructive confirms: when prompt.kind is confirm and the question implies deletion, publication, or overwrite, ask the human before answering.",
  "6. Verification: confirm success by the artifact (file exists, build passes, page serves), never by exit code alone; a wizard can exit 0 having written nothing.",
  "7. Idle is a heuristic: state idle means output paused for 250ms, not that input is wanted; pair it with wait_for on the expected prompt text.",
  "8. Raw keys always work: when prompt.kind is unknown, answer with named keys from the key table and re-read; use raw only when no named key covers the input.",
  "9. Share deliberately: a sessionId is readable and drivable by any connected client; do not put two agents on one session unless keystroke sharing is intended.",
  "10. Cleanup: kill sessions you start; an exited-but-open panel (grandchildren holding the PTY) still accepts input and should be killed when done.",
  "11. Filesystem scope: cwd and default paths are on the server filesystem; with Docker HTTP that is the container filesystem, not the client's workspace, unless a volume is mounted.",
  "Token budget: prefer screen over raw (rawTail is token-expensive; request raw only to debug escape-level behaviour); pass deltaSince from the prior seq so unchanged reads omit the screen. Keep cols/rows small (80x24 default). In wait_for, avoid backtracking-prone regex patterns.",
].join("\n");

export function createServer(
  manager: SessionManager = new SessionManager(loadConfig()),
): McpServer {
  const server = new McpServer(
    { name: "pty-drive", version: pkg.version },
    {
      adapter: new ValibotJsonSchemaAdapter(),
      capabilities: { tools: {} },
      instructions,
    },
  );
  registerPtyDrive(server, manager);
  return server;
}

if (import.meta.main) {
  const manager = new SessionManager(loadConfig());
  manager.startReaper();
  new StdioTransport(createServer(manager)).listen();
}
