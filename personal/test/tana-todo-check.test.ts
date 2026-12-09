import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Refusal } from "../../src/writers";
import { settle, SIGN_IN_EXPIRED, TANA_MCP_URL, type Fetch } from "../src/tana-oauth";
import { McpRefusal, mcpClient, type McpClient } from "../src/tana-mcp";
import { checkMain } from "../src/tana-todos";

type Call = { tool: string; args: Record<string, unknown> };

/** A Tana with the given nodes (id to done) behind the McpClient seam; it records every call. */
function fakeTana(nodes: Record<string, boolean>, fail?: (tool: string) => Error | undefined) {
  const calls: Call[] = [];
  const client: McpClient = {
    async call(tool, args) {
      calls.push({ tool, args });
      const failure = fail?.(tool);
      if (failure) throw failure;
      const id = String(args.nodeId);
      if (!(id in nodes)) throw new McpRefusal(`Tana's MCP server refused the ${tool}: Node not found: ${id}`, `Node not found: ${id}`);
      if (tool === "read_node") return nodes[id] ? "- [x] Pay the bill <!-- done: 2026-12-08T10:00:00.000Z -->" : "- [ ] Pay the bill";
      if (tool === "edit_node") {
        nodes[id] = true;
        return "Updated Pay the bill";
      }
      throw new Error(`unexpected tool ${tool}`);
    },
  };
  return { client, calls, nodes };
}

let dir = "";
let ledger = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tana-check-"));
  ledger = join(dir, "state", "tana-checks.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const request = (over: Record<string, unknown> = {}) => JSON.stringify({ action: "check", source: "tana", id: "n1", requestId: "r1", ...over });
const run = (text: string, client: McpClient) => settle((note) => checkMain(text, client, { ledgerPath: ledger, now: () => 1_000 }, note));
const writes = (calls: Call[]) => calls.filter((c) => c.tool === "edit_node");

it("checks an unchecked node off in Tana with the request id as idempotency key and exits 0", async () => {
  const tana = fakeTana({ n1: false });
  const out = await run(request(), tana.client);
  expect(out).toEqual({ code: 0, stdout: "", stderr: "" });
  expect(tana.nodes.n1).toBe(true);
  expect(writes(tana.calls)).toEqual([{ tool: "edit_node", args: { nodeId: "n1", done: true, idempotencyKey: "r1" } }]);
});

it("exits 0 and writes nothing when the node is already checked", async () => {
  const tana = fakeTana({ n1: true });
  const out = await run(request(), tana.client);
  expect(out.code).toBe(0);
  expect(tana.calls.map((c) => c.tool)).toEqual(["read_node"]);
});

it("exits 0 without calling the server again for a request id it already finished", async () => {
  const tana = fakeTana({ n1: false });
  expect((await run(request(), tana.client)).code).toBe(0);
  const before = tana.calls.length;
  tana.nodes.n1 = false;
  const again = await run(request(), tana.client);
  expect(again).toEqual({ code: 0, stdout: "", stderr: "" });
  expect(tana.calls).toHaveLength(before);
  expect(JSON.parse(readFileSync(ledger, "utf8")).r1.id).toBe("n1");
});

it("refuses another action, a missing id or input that is not JSON with one stderr line and calls nothing", async () => {
  for (const text of [request({ action: "uncheck" }), request({ id: undefined }), request({ id: "" }), request({ requestId: undefined }), request({ id: "../x" }), "not json", "[]"]) {
    const tana = fakeTana({ n1: false });
    const out = await run(text, tana.client);
    expect(out.code).toBe(1);
    expect(out.stdout).toBe("");
    expect(out.stderr.trimEnd().split("\n")).toHaveLength(1);
    expect(tana.calls).toHaveLength(0);
  }
});

it("names a missing action as a missing field, not as an action called undefined", async () => {
  const tana = fakeTana({ n1: false });
  const out = await run(request({ action: undefined }), tana.client);
  expect(out).toEqual({ code: 1, stdout: "", stderr: "The check request is not valid (action).\n" });
  expect(tana.calls).toHaveLength(0);
});

it("exits 0 with one stderr line when the node is gone between the read and the check-off", async () => {
  const tana = fakeTana({ n1: false }, (t) => (t === "edit_node" ? new McpRefusal("Tana's MCP server refused the check-off of the todo: Node not found: n1", "Node not found: n1") : undefined));
  const out = await run(request(), tana.client);
  expect(out).toEqual({ code: 0, stdout: "", stderr: "Tana has no node n1 any more, so there is nothing to check off.\n" });
});

it("exits 1 with one stderr line when the server refuses or fails, and records nothing", async () => {
  for (const tool of ["read_node", "edit_node"]) {
    const tana = fakeTana({ n1: false }, (t) => (t === tool ? new Refusal(`Tana's MCP server answered the ${t} with HTTP 503.`) : undefined));
    const out = await run(request(), tana.client);
    expect(out).toEqual({ code: 1, stdout: "", stderr: `Tana's MCP server answered the ${tool} with HTTP 503.\n` });
    expect(() => readFileSync(ledger)).toThrow();
  }
});

it("exits 0 with one stderr line when the node no longer exists", async () => {
  const tana = fakeTana({});
  const out = await run(request({ id: "gone1" }), tana.client);
  expect(out).toEqual({ code: 0, stdout: "", stderr: "Tana has no node gone1 any more, so there is nothing to check off.\n" });
  expect(writes(tana.calls)).toHaveLength(0);
});

it("still exits 0 when the check-off worked but the ledger cannot be written", async () => {
  writeFileSync(join(dir, "state"), "a file where the state directory should be");
  const tana = fakeTana({ n1: false });
  const out = await run(request(), tana.client);
  expect(out.code).toBe(0);
  expect(out.stderr).toBe("Checked off n1 in Tana, but could not record it, so a retry will ask Tana again.\n");
  expect(tana.nodes.n1).toBe(true);
});

/** The real MCP client against a fake hosted server, so Tana's own answers reach checkMain as the bin sees them. */
function server(tool: (name: string, args: Record<string, unknown>, id: unknown) => Response) {
  const tools: string[] = [];
  const fetch: Fetch = async (url, init) => {
    expect(url).toBe(TANA_MCP_URL);
    const message = JSON.parse(String(init?.body));
    if (message.method === "initialize") return Response.json({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } });
    if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
    tools.push(message.params.name);
    return tool(message.params.name, message.params.arguments, message.id);
  };
  return { client: mcpClient({ name: "desk-tana-todo-check", fetch, token: async () => "at-test" }), tools };
}

const text = (id: unknown, body: string, isError = false) => Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: body }], ...(isError ? { isError } : {}) } });

it("reads Tana's 'Node not found' tool error as a node that is gone", async () => {
  const s = server((_name, args, id) => text(id, `Node not found: ${args.nodeId}`, true));
  const out = await run(request({ id: "gone2" }), s.client);
  expect(out).toEqual({ code: 0, stdout: "", stderr: "Tana has no node gone2 any more, so there is nothing to check off.\n" });
  expect(s.tools).toEqual(["read_node"]);
});

it("exits 1 on any other tool error from Tana", async () => {
  const s = server((name, _args, id) => (name === "read_node" ? text(id, "- [ ] Pay the bill") : text(id, "Permission denied", true)));
  const out = await run(request(), s.client);
  expect(out).toEqual({ code: 1, stdout: "", stderr: "Tana's MCP server refused the check-off of the todo: Permission denied\n" });
});

it("exits 1 with the sign-in-again message when Tana answers 401", async () => {
  const s = server(() => new Response("expired", { status: 401 }));
  const out = await run(request(), s.client);
  expect(out).toEqual({ code: 1, stdout: "", stderr: `${SIGN_IN_EXPIRED}\n` });
});
