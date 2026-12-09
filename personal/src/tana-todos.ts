import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type DeskSourceTodo, SourceCheckRequestSchema } from "../../src/cortex-contract";
import { readLedger, writeLedger } from "../../src/ledger";
import { isRecord } from "../../src/guards";
import { Refusal } from "../../src/writers";
import { nodeUrl } from "./tana";
import { clip, McpRefusal, squash, type McpClient } from "./tana-mcp";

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
  /** Todos printed without a due date although Tana has one set, because it could not be read. */
  unreadDue: number;
}

/** Every open, non-template node with the todo tag (or a tag extending it), with its due date when it has one. */
export async function listTodos(client: McpClient, opts: TodoOptions): Promise<TodoList> {
  const scope = opts.workspace ? { workspaceIds: [opts.workspace] } : {};
  const open = [{ hasType: opts.tag }, { not: { is: "done" } }, { not: { is: "template" } }];
  const [anyText, openText, dueText] = await Promise.all([
    client.call("search_nodes", { query: { hasType: opts.tag }, limit: 1, ...scope }, "check of the todo tag"),
    client.call("search_nodes", { query: { and: open }, limit: PAGE_LIMIT, ...scope }, "search for open todos"),
    client.call("search_nodes", { query: { and: [...open, { field: { fieldId: DUE_FIELD, state: "set" } }] }, limit: PAGE_LIMIT, ...scope }, "search for due dates"),
  ]);
  if (readPage(anyText, "check of the todo tag").length === 0) {
    throw new Refusal(`No node in the searched workspace carries the tag ${opts.tag}, so the list would be empty; check --tag and --workspace.`);
  }
  const found = readPage(openText, "search for open todos");
  const withDue = readPage(dueText, "search for due dates");
  const todos = found.filter((n) => !n.template).map((n) => ({ ...n, name: squash(n.name) }));
  const titled = todos.filter((n) => n.name);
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
      title: clip(n.name, TITLE_MAX),
      url: nodeUrl(n.id),
      ...(note ? { note: clip(note, NOTE_MAX) } : {}),
      ...(due ? { dueDate: due } : {}),
      ...(created ? { createdAt: created } : {}),
    };
  });
  const unreadDue = [...dues.values()].filter((d) => d === undefined).length;
  return { items, skipped: todos.length - titled.length, unreadDue };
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
  if (list.unreadDue) note(`Printed ${list.unreadDue} Tana todo${list.unreadDue === 1 ? "" : "s"} without a due date because Tana's due date could not be read.`);
  return JSON.stringify({ items: list.items });
}

/** Where desk-tana-todo-check remembers the request ids it finished, beside desk-note-tana's ledger. */
export const checkLedgerPath = (env: Record<string, string | undefined>): string =>
  join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "cortex-desk-adapters", "tana-checks.json");

export interface CheckOptions {
  ledgerPath: string;
  now?: () => number;
}

/** Tana's idempotency keys are at most 128 characters; a longer request id goes without one and relies on the ledger. */
const IDEMPOTENCY_MAX = 128;
/** read_node marks a completed root node with this comment, also for legacy completions without a date. */
const DONE_MARK = /<!--\s*done:/;
const NOT_FOUND = /^\s*Node not found\b/i;

/** The request Cortex writes on a source's complete command's stdin; anything else is refused before Tana is called. */
export function readCheck(text: string): { id: string; requestId: string } {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Refusal("The request is not valid JSON.");
  }
  if (isRecord(body) && body.action !== "check") throw new Refusal(`This command checks todos off; it does not handle the action ${JSON.stringify(body.action)}.`);
  const parsed = SourceCheckRequestSchema.safeParse(body);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((i) => i.path.join(".") || "request"))].join(", ");
    throw new Refusal(`The check request is not valid (${fields}).`);
  }
  if (!TANA_ID.test(parsed.data.id)) throw new Refusal(`"${clip(squash(parsed.data.id), 80)}" is not a Tana node id.`);
  return { id: parsed.data.id, requestId: parsed.data.requestId };
}

const missing = (error: unknown): boolean => error instanceof McpRefusal && NOT_FOUND.test(error.reason);

/**
 * desk-tana-todo-check: checks one Tana node off, once per request id. A node already done is left as it is; a node
 * that no longer exists is nothing left to do, so it succeeds with a note.
 */
export async function checkMain(text: string, client: McpClient, opts: CheckOptions, note: (line: string) => void): Promise<void> {
  const { id, requestId } = readCheck(text);
  const now = opts.now ?? Date.now;
  if ((await readLedger(opts.ledgerPath, now()))[requestId]) return;
  let outline: string;
  try {
    outline = await client.call("read_node", { nodeId: id, maxDepth: 0 }, "read of the todo");
  } catch (error) {
    if (!missing(error)) throw error;
    note(`Tana has no node ${id} any more, so there is nothing to check off.`);
    return;
  }
  if (!DONE_MARK.test(outline)) {
    try {
      await client.call("edit_node", { nodeId: id, done: true, ...(requestId.length <= IDEMPOTENCY_MAX ? { idempotencyKey: requestId } : {}) }, "check-off of the todo");
    } catch (error) {
      if (!missing(error)) throw error;
      note(`Tana has no node ${id} any more, so there is nothing to check off.`);
      return;
    }
  }
  try {
    const ledger = await readLedger(opts.ledgerPath, now());
    ledger[requestId] = { id, at: now() };
    await writeLedger(opts.ledgerPath, ledger);
  } catch {
    note(`Checked off ${id} in Tana, but could not record it, so a retry will ask Tana again.`);
  }
}
