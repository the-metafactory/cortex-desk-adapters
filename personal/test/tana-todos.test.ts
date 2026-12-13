import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SourceOutputSchema, SourceTodoSchema } from "../../src/cortex-contract";
import { Refusal } from "../../src/writers";
import { accessToken, settle, SIGN_IN_EXPIRED, TANA_MCP_URL, type Fetch } from "../src/tana-oauth";
import { mcpClient, type McpClient } from "../src/tana-mcp";
import { dueDate, PAGE_LIMIT, todosMain } from "../src/tana-todos";

const FIXTURES = join(import.meta.dir, "fixtures", "tana-todos");
const recorded = (name: string): string => readFileSync(join(FIXTURES, name), "utf8");
const ZONE = "Europe/Zurich";

type Call = { tool: string; args: Record<string, unknown> };

/** An MCP client that answers from recorded pages; override replaces the answer for one step. */
function recordedClient(override: Partial<Record<"tag" | "open" | "due" | "read", () => string>> = {}) {
  const calls: Call[] = [];
  const client: McpClient = {
    async call(tool, args) {
      calls.push({ tool, args });
      if (tool === "search_nodes" && args.limit === 1) return override.tag ? override.tag() : JSON.stringify([{ id: "todoA1", name: "Renew the passport" }]);
      if (tool === "search_nodes") {
        const due = JSON.stringify(args.query).includes("SYS_A61");
        if (due) return override.due ? override.due() : recorded("search-due.json");
        return override.open ? override.open() : recorded("search-open.json");
      }
      if (tool === "read_node") return override.read ? override.read() : recorded(`read-${args.nodeId}.md`);
      throw new Error(`unexpected tool ${tool}`);
    },
  };
  return { client, calls };
}

const run = (client: McpClient, argv = ["--tag", "tagTodo"]) => settle((note) => todosMain(argv, client, note, ZONE));

it("prints every open todo from the recorded pages as SDK todo items and exits 0", async () => {
  const { client, calls } = recordedClient();
  const out = await run(client);
  expect(out.code).toBe(0);
  const printed = JSON.parse(out.stdout);
  expect(printed).toEqual({
    capabilities: ["attention"],
    items: [
      { kind: "todo", id: "todoA1", title: "Renew the passport", url: "https://app.tana.inc/?nodeid=todoA1", dueDate: "2026-12-10", createdAt: "2026-03-24T06:05:18.283Z" },
      { kind: "todo", id: "todoB2", title: "Read the RFC draft", url: "https://app.tana.inc/?nodeid=todoB2", note: "Section 4 first", createdAt: "2026-11-02T08:00:00.000Z" },
      { kind: "todo", id: "todoC3", title: "Book the dentist", url: "https://app.tana.inc/?nodeid=todoC3", dueDate: "2026-12-12", createdAt: "2026-12-01T10:00:00.000Z" },
    ],
  });
  SourceOutputSchema.parse(printed);
  for (const item of printed.items) expect(SourceTodoSchema.parse(item)).toEqual(item);
  expect(calls.filter((c) => c.tool === "read_node").map((c) => c.args.nodeId)).toEqual(["todoA1", "todoC3"]);
  expect(calls.find((c) => c.args.limit === 1)?.args.query).toEqual({ hasType: "tagTodo" });
  const searches = calls.filter((c) => c.tool === "search_nodes" && c.args.limit !== 1);
  expect(searches).toHaveLength(2);
  for (const s of searches) {
    expect(s.args.limit).toBe(PAGE_LIMIT);
    expect(JSON.stringify(s.args.query)).toContain(JSON.stringify([{ hasType: "tagTodo" }, { not: { is: "done" } }, { not: { is: "template" } }]).slice(1, -1));
  }
});

it("leaves out templates, trashed nodes and empty titles, and names the empty titles on stderr", async () => {
  const out = await run(recordedClient().client);
  const ids = JSON.parse(out.stdout).items.map((i: { id: string }) => i.id);
  expect(ids).not.toContain("tagRead");
  expect(ids).not.toContain("todoF6");
  expect(ids).not.toContain("todoD4");
  expect(ids).not.toContain("todoE5");
  expect(out.stderr).toBe("Skipped 2 open Tana todos with an empty title.\n");
});

it("searches only the workspace given with --workspace", async () => {
  const { client, calls } = recordedClient();
  expect((await run(client, ["--tag", "tagTodo", "--workspace", "ws1"])).code).toBe(0);
  for (const s of calls.filter((c) => c.tool === "search_nodes")) expect(s.args.workspaceIds).toEqual(["ws1"]);
});

for (const step of ["tag", "open", "due", "read"] as const) {
  it(`prints nothing and exits 1 with one stderr line when the ${step} call fails`, async () => {
    const { client } = recordedClient({
      [step]: () => {
        throw new Refusal("Tana's MCP server answered the search for open todos with HTTP 502.");
      },
    });
    const out = await run(client);
    expect(out).toEqual({ code: 1, stdout: "", stderr: "Tana's MCP server answered the search for open todos with HTTP 502.\n" });
  });
}

for (const [label, answer] of [
  ["text that is not JSON", "search_nodes: something went wrong"],
  ["an object instead of a list", JSON.stringify({ nodes: [] })],
  ["a node without an id", JSON.stringify([{ name: "x" }])],
] as const) {
  it(`exits 1 when a page is ${label}`, async () => {
    for (const step of ["open", "due"] as const) {
      const out = await run(recordedClient({ [step]: () => answer }).client);
      expect(out.code).toBe(1);
      expect(out.stdout).toBe("");
      expect(out.stderr.trim().split("\n")).toHaveLength(1);
      expect(out.stderr).toContain("could not be read");
    }
  });
}

it("exits 1 when a search comes back full, because Tana offers no next page", async () => {
  const full = JSON.stringify(Array.from({ length: PAGE_LIMIT }, (_, i) => ({ id: `n${i}`, name: `Task ${i}`, docType: "content" })));
  const out = await run(recordedClient({ open: () => full }).client);
  expect(out.code).toBe(1);
  expect(out.stdout).toBe("");
  expect(out.stderr).toContain("may be incomplete");
});

it("prints a todo whose set due date cannot be read without it, and says so on stderr", async () => {
  const out = await run(recordedClient({ read: () => "- Renew the passport #todo" }).client);
  expect(out.code).toBe(0);
  expect(JSON.parse(out.stdout).items.some((i: { dueDate?: string }) => i.dueDate)).toBe(false);
  expect(out.stderr).toContain("Printed 2 Tana todos without a due date because Tana's due date could not be read.\n");
});

it("exits 1 instead of printing an empty list when no node in the searched workspace carries the tag", async () => {
  const { client } = recordedClient({ tag: () => "[]", open: () => "[]", due: () => "[]" });
  const out = await run(client, ["--tag", "otherTag", "--workspace", "ws2"]);
  expect(out.code).toBe(1);
  expect(out.stdout).toBe("");
  expect(out.stderr).toBe("No node in the searched workspace carries the tag otherTag, so the list would be empty; check --tag and --workspace.\n");
});

it("prints an empty list when the tag is in use but no todo is open", async () => {
  const out = await run(recordedClient({ open: () => "[]", due: () => "[]" }).client);
  expect(out.code).toBe(0);
  expect(out.stderr).toBe("");
  expect(JSON.parse(out.stdout)).toEqual({ capabilities: ["attention"], items: [] });
});

it("refuses to run without a usable --tag", async () => {
  for (const argv of [[], ["--tag", "../x"], ["--tag", "t", "--bogus"], ["--tag", "t", "--workspace", "a b"]]) {
    const { client, calls } = recordedClient();
    const out = await run(client, argv);
    expect(out.code).toBe(1);
    expect(out.stdout).toBe("");
    expect(calls).toHaveLength(0);
  }
});

it("cuts a long title and a long note to the SDK limits", async () => {
  const long = JSON.stringify([{ id: "long1", name: "t".repeat(600), description: "n".repeat(5000), docType: "content" }]);
  const out = await run(recordedClient({ open: () => long, due: () => "[]" }).client);
  const [item] = JSON.parse(out.stdout).items;
  expect(item.title).toHaveLength(500);
  expect(item.note).toHaveLength(4000);
  expect(SourceTodoSchema.parse(item)).toEqual(item);
});

it("reads the due date as a local calendar date", () => {
  expect(dueDate("- **Due date**: [[date:2026-12-10]]", ZONE)).toBe("2026-12-10");
  expect(dueDate("- **Due date**: [[date:2026-12-11T23:30:00.000Z]]", ZONE)).toBe("2026-12-12");
  expect(dueDate("- **Due date**: [[date:2026-12-11T23:30:00.000Z]]", "America/New_York")).toBe("2026-12-11");
  expect(dueDate("- **Due date**: [[date:2026-12-10/2026-12-14]]", ZONE)).toBe("2026-12-10");
  expect(dueDate("- **Do Date**: [[date:2026-12-10]]", ZONE)).toBeUndefined();
  expect(dueDate("- **Due date**: [[date:soon]]", ZONE)).toBeUndefined();
});

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tana-todos-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("exits 1 with the sign-in-again message when the stored sign-in has expired", async () => {
  const signIn = { clientId: "c1", tokenEndpoint: "https://auth.test/oauth/token", resource: TANA_MCP_URL, refreshToken: "rt-old" };
  const tokenFetch: Fetch = async () => Response.json({ error: "invalid_grant" }, { status: 400 });
  const mcpCalls: string[] = [];
  const client = mcpClient({
    name: "desk-tana-todos",
    fetch: async (url) => {
      mcpCalls.push(url);
      return new Response("unexpected", { status: 500 });
    },
    token: () =>
      accessToken({
        fetch: tokenFetch,
        store: { get: async () => JSON.stringify(signIn), set: async () => {} },
        now: () => 0,
        lockDir: join(dir, "lock"),
        sleep: async () => {},
      }),
  });
  const out = await run(client);
  expect(out).toEqual({ code: 1, stdout: "", stderr: `${SIGN_IN_EXPIRED}\n` });
  expect(mcpCalls).toHaveLength(0);
});

/** A fake hosted MCP server: records each JSON-RPC message and answers tools/call from the given handler. */
function fakeServer(tool: (name: string, args: Record<string, unknown>) => Response) {
  const seen: { headers: Headers; message: Record<string, unknown> }[] = [];
  const fetch: Fetch = async (url, init) => {
    expect(url).toBe(TANA_MCP_URL);
    const message = JSON.parse(String(init?.body));
    const headers = new Headers(init?.headers);
    seen.push({ headers, message });
    if (message.method === "initialize") return Response.json({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } });
    if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
    return tool(message.params.name, message.params.arguments);
  };
  return { fetch, seen };
}

const toolText = (id: unknown, text: string, isError = false) => ({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], ...(isError ? { isError } : {}) } });

it("speaks MCP over HTTP: one handshake, bearer token, then tools/call; reads JSON and event-stream answers", async () => {
  let n = 0;
  const { fetch, seen } = fakeServer((name) => {
    n++;
    const body = toolText(n + 2, `answer from ${name}`);
    if (n === 2) return new Response(`event: message\ndata: ${JSON.stringify(body)}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
    return Response.json(body);
  });
  let tokens = 0;
  const client = mcpClient({ name: "desk-tana-todos", fetch, token: async () => (tokens++, "at-test") });
  expect(await client.call("get_tag_schema", { tagId: "t" }, "check")).toBe("answer from get_tag_schema");
  expect(await client.call("search_nodes", { query: {} }, "search")).toBe("answer from search_nodes");
  expect(seen.map((s) => s.message.method)).toEqual(["initialize", "notifications/initialized", "tools/call", "tools/call"]);
  expect((seen[0]!.message.params as { clientInfo: { name: string } }).clientInfo.name).toBe("desk-tana-todos");
  expect(seen.every((s) => s.headers.get("authorization") === "Bearer at-test")).toBe(true);
  expect(tokens).toBe(1);
});

it("turns a tool error, an HTTP error and a 401 into one plain sentence", async () => {
  const cases: [Response, string][] = [
    [Response.json(toolText(3, "search_nodes failed: Provide at least one search operator.", true)), "Tana's MCP server refused the search: search_nodes failed: Provide at least one search operator."],
    [new Response("bad gateway", { status: 502 }), "Tana's MCP server answered the search with HTTP 502."],
    [new Response("no", { status: 401 }), SIGN_IN_EXPIRED],
    [Response.json({ jsonrpc: "2.0", id: 3, error: { code: -32602, message: "Unknown tool" } }), "Tana's MCP server refused the search: Unknown tool"],
    [new Response("<html>", { headers: { "Content-Type": "text/html" } }), "Tana's answer to the search could not be read."],
  ];
  for (const [answer, sentence] of cases) {
    const client = mcpClient({ name: "desk-tana-todos", fetch: fakeServer(() => answer).fetch, token: async () => "at" });
    await expect(client.call("search_nodes", {}, "search")).rejects.toThrow(sentence);
  }
});

it("ends a call that gets no answer by the deadline", async () => {
  const client = mcpClient({
    name: "desk-tana-todos",
    fetch: (_url, init) => new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))),
    token: async () => "at",
    timeoutMs: 20,
  });
  await expect(client.call("search_nodes", {}, "search")).rejects.toThrow("did not answer");
});
