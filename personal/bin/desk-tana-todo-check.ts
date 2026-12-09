#!/usr/bin/env bun
/**
 * desk-tana-todo-check: a Desk source's complete command. Reads `{ "action": "check", "source", "id", "requestId" }` on
 * stdin and checks the Tana node `id` off through Tana's hosted MCP server with the desk-tana-login sign-in, once per
 * request id. Exits 0 when the node is done (or gone); otherwise prints one stderr line and exits 1.
 */
import { accessToken, runTana, tokenDeps } from "../src/tana-oauth";
import { mcpClient } from "../src/tana-mcp";
import { checkLedgerPath, checkMain } from "../src/tana-todos";

const client = mcpClient({ name: "desk-tana-todo-check", fetch: (url, init) => fetch(url, init), token: () => accessToken(tokenDeps(process.env)) });
await runTana(async (note) => checkMain(await new Response(Bun.stdin.stream()).text(), client, { ledgerPath: checkLedgerPath(process.env) }, note));
