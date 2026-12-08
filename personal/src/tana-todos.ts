import { parseArgs } from "node:util";
import type { DeskSourceTodo } from "../../src/cortex-contract";
import { isRecord } from "../../src/guards";
import { Refusal } from "../../src/writers";
import { nodeUrl } from "./tana";
import { FETCH_TIMEOUT_MS, SIGN_IN_EXPIRED, TANA_MCP_URL, withDeadline, type Fetch } from "./tana-oauth";

/**
 * desk-tana-todos: every open (unchecked) node tagged #todo, read through Tana's hosted MCP server, as Desk `todo` items.
 * A successful run is the complete open list, so anything that keeps a run from seeing all of it fails the run.
 */

/** search_nodes returns at most this many nodes and offers no next page; a full answer may be cut short. */
export const PAGE_LIMIT = 1000;
export const TITLE_MAX = 500;
export const NOTE_MAX = 4000;
/** Tana's system "Due date" field. */
export const DUE_FIELD = "SYS_A61";
const READ_CONCURRENCY = 4;
const PROTOCOL_VERSION = "2025-06-18";

/** One tool call on Tana's MCP server; resolves the text the tool answered, rejects with a Refusal. */
export interface McpClient {
  call(tool: string, args: Record<string, unknown>, what: string): Promise<string>;
}

export interface McpDeps {
  fetch: Fetch;
  token: () => Promise<string>;
  url?: string;
  timeoutMs?: number;
}

const oneLine = (s: string, max = 200): string => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** The JSON-RPC message in a response body: plain JSON, or the last data event of a text/event-stream answer. */
function rpcMessage(text: string, contentType: string): unknown {
  if (contentType.includes("text/event-stream")) {
    const events = text.split(/\r?\n\r?\n/).map((block) =>
      block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n"),
    );
    text = events.filter(Boolean).pop() ?? "";
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A client for Tana's MCP server over streamable HTTP: one initialize per client, then tools/call requests. */
export function mcpClient(deps: McpDeps): McpClient {
  const url = deps.url ?? TANA_MCP_URL;
  const timeoutMs = deps.timeoutMs ?? FETCH_TIMEOUT_MS;
  let token: Promise<string> | undefined;
  let session: string | undefined;
  let ready: Promise<void> | undefined;
  let nextId = 1;

  const post = async (message: Record<string, unknown>, what: string): Promise<unknown> => {
    token ??= deps.token();
    const bearer = await token;
    return withDeadline(timeoutMs, what, async (signal) => {
      let response: Response;
      try {
        response = await deps.fetch(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${bearer}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "MCP-Protocol-Version": PROTOCOL_VERSION,
            ...(session ? { "Mcp-Session-Id": session } : {}),
          },
          body: JSON.stringify(message),
          signal,
        });
      } catch (error) {
        throw new Refusal(`Tana's MCP server could not be reached for the ${what} (${(error as Error).message}).`);
      }
      if (response.status === 401) throw new Refusal(SIGN_IN_EXPIRED);
      if (!response.ok) throw new Refusal(`Tana's MCP server answered the ${what} with HTTP ${response.status}.`);
      session = response.headers.get("mcp-session-id") ?? session;
      if (!("id" in message)) return undefined;
      const body = rpcMessage(await response.text(), response.headers.get("content-type") ?? "");
      if (!isRecord(body)) throw new Refusal(`Tana's answer to the ${what} could not be read.`);
      if (isRecord(body.error)) throw new Refusal(`Tana's MCP server refused the ${what}: ${oneLine(String(body.error.message ?? "no reason given"))}`);
      return body.result;
    });
  };

  const initialize = async (): Promise<void> => {
    await post(
      { jsonrpc: "2.0", id: nextId++, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "desk-tana-todos", version: "1" } } },
      "MCP handshake",
    );
    await post({ jsonrpc: "2.0", method: "notifications/initialized" }, "MCP handshake");
  };

  return {
    async call(tool, args, what) {
      ready ??= initialize();
      await ready;
      const result = await post({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name: tool, arguments: args } }, what);
      const content = isRecord(result) && Array.isArray(result.content) ? result.content : undefined;
      const text = content?.find((c): c is { type: "text"; text: string } => isRecord(c) && c.type === "text" && typeof c.text === "string")?.text;
      if (text === undefined) throw new Refusal(`Tana's answer to the ${what} could not be read.`);
      if (isRecord(result) && result.isError === true) throw new Refusal(`Tana's MCP server refused the ${what}: ${oneLine(text)}`);
      return text;
    },
  };
}

interface FoundNode {
  id: string;
  name: string;
  description?: string;
  created?: string;
  template: boolean;
}

/** One search answer: a JSON array of nodes with ids, fewer than PAGE_LIMIT of them, or the run fails. */
function readPage(text: string, what: string): FoundNode[] {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (!Array.isArray(body) || !body.every((n) => isRecord(n) && typeof n.id === "string" && n.id.length > 0)) {
    throw new Refusal(`Tana's answer to the ${what} could not be read.`);
  }
  if (body.length >= PAGE_LIMIT) {
    throw new Refusal(`Tana answered the ${what} with ${PAGE_LIMIT} nodes, its most for one search, and offers no next page, so the list may be incomplete.`);
  }
  return (body as Record<string, unknown>[]).map((n) => ({
    id: n.id as string,
    name: typeof n.name === "string" ? n.name : "",
    ...(typeof n.description === "string" ? { description: n.description } : {}),
    ...(typeof n.created === "string" ? { created: n.created } : {}),
    template: n.docType === "tagDef" || n.inTrash === true,
  }));
}

const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

const localDate = (ms: number, timeZone?: string): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);

/** The node's "Due date" from read_node's markdown outline with raw dates, as a local calendar date; undefined when absent or unreadable. */
export function dueDate(markdown: string, timeZone?: string): string | undefined {
  const raw = /\*\*Due date\*\*:\s*\[\[date:([^\]]+)\]\]/.exec(markdown)?.[1];
  const start = raw?.split("/")[0]?.trim();
  if (!start) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(start)) return start;
  const ms = Date.parse(start);
  return Number.isNaN(ms) ? undefined : localDate(ms, timeZone);
}

async function inBatches<T, R>(list: T[], size: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < list.length; i += size) out.push(...(await Promise.all(list.slice(i, i + size).map(run))));
  return out;
}

export interface TodoOptions {
  tag: string;
  workspace?: string;
  /** The zone due dates with a time are read in; the host's by default. */
  timeZone?: string;
}

export interface TodoList {
  items: DeskSourceTodo[];
  /** Open todos left out because their title is empty. */
  skipped: number;
}

/** Every open, non-template node with the todo tag (or a tag extending it), with its due date when it has one. */
export async function listTodos(client: McpClient, opts: TodoOptions): Promise<TodoList> {
  const scope = opts.workspace ? { workspaceIds: [opts.workspace] } : {};
  const open = [{ hasType: opts.tag }, { not: { is: "done" } }, { not: { is: "template" } }];
  await client.call("get_tag_schema", { tagId: opts.tag, includeEditInstructions: false }, "check of the todo tag");
  const found = readPage(await client.call("search_nodes", { query: { and: open }, limit: PAGE_LIMIT, ...scope }, "search for open todos"), "search for open todos");
  const withDue = readPage(
    await client.call("search_nodes", { query: { and: [...open, { field: { fieldId: DUE_FIELD, state: "set" } }] }, limit: PAGE_LIMIT, ...scope }, "search for due dates"),
    "search for due dates",
  );
  const todos = found.filter((n) => !n.template);
  const titled = todos.filter((n) => n.name.replace(/\s+/g, " ").trim());
  const dueIds = new Set(withDue.map((n) => n.id));
  const dues = new Map(
    await inBatches(titled.filter((n) => dueIds.has(n.id)), READ_CONCURRENCY, async (n) => {
      const markdown = await client.call("read_node", { nodeId: n.id, rawDates: true, maxDepth: 1 }, "read of a todo's due date");
      return [n.id, dueDate(markdown, opts.timeZone)] as const;
    }),
  );
  const items = titled.map((n): DeskSourceTodo => {
    const note = n.description?.trim();
    const due = dues.get(n.id);
    const created = n.created && !Number.isNaN(Date.parse(n.created)) ? n.created : undefined;
    return {
      kind: "todo",
      id: n.id,
      title: clip(n.name.replace(/\s+/g, " ").trim(), TITLE_MAX),
      url: nodeUrl(n.id),
      ...(note ? { note: clip(note, NOTE_MAX) } : {}),
      ...(due ? { dueDate: due } : {}),
      ...(created ? { createdAt: created } : {}),
    };
  });
  return { items, skipped: todos.length - titled.length };
}

const TANA_ID = /^[\w-]{1,64}$/;

/** The command: parses its flags, lists the todos and returns the `{ items }` line; a skipped count goes to note. */
export async function todosMain(argv: string[], client: McpClient, note: (line: string) => void, timeZone?: string): Promise<string> {
  let values: { tag?: string; workspace?: string };
  try {
    ({ values } = parseArgs({ args: argv, options: { tag: { type: "string" }, workspace: { type: "string" } }, strict: true, allowPositionals: false }));
  } catch (error) {
    throw new Refusal(`${(error as Error).message}. Usage: desk-tana-todos --tag <tagId> [--workspace <workspaceId>]`);
  }
  if (!values.tag || !TANA_ID.test(values.tag)) throw new Refusal("Give the Tana id of the todo tag with --tag <tagId>.");
  if (values.workspace !== undefined && !TANA_ID.test(values.workspace)) throw new Refusal(`"${values.workspace}" is not a Tana workspace id.`);
  const list = await listTodos(client, { tag: values.tag, workspace: values.workspace, timeZone });
  if (list.skipped) note(`Skipped ${list.skipped} open Tana todo${list.skipped === 1 ? "" : "s"} with an empty title.`);
  return JSON.stringify({ items: list.items });
}
