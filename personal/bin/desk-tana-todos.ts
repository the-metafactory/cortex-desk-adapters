#!/usr/bin/env bun
/**
 * desk-tana-todos: a Desk source that prints every open (unchecked) Tana node tagged #todo, or with a tag extending it,
 * as `{ "capabilities": ["attention"], "items": [{ "kind": "todo", ... }] }`, read through Tana's hosted MCP server with the desk-tana-login sign-in.
 * Exits 1 with one stderr line, printing nothing, when it cannot read the complete list.
 * Usage: desk-tana-todos --tag <tagId> [--workspace <workspaceId>]
 */
import { accessToken, runTana, tokenDeps } from "../src/tana-oauth";
import { mcpClient } from "../src/tana-mcp";
import { todosMain } from "../src/tana-todos";

const client = mcpClient({ name: "desk-tana-todos", fetch: (url, init) => fetch(url, init), token: () => accessToken(tokenDeps(process.env)) });
await runTana((note) => todosMain(process.argv.slice(2), client, note));
