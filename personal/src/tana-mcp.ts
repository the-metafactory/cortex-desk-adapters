import { isRecord } from "../../src/guards";
import { Refusal } from "../../src/writers";
import { FETCH_TIMEOUT_MS, SIGN_IN_EXPIRED, TANA_MCP_URL, withDeadline, type Fetch } from "./tana-oauth";

/** A client for Tana's hosted MCP server over streamable HTTP, for the commands that read or check off Tana nodes. */

const PROTOCOL_VERSION = "2025-06-18";

export const squash = (s: string): string => s.replace(/\s+/g, " ").trim();

export const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

const oneLine = (s: string, max = 200): string => clip(squash(s), max);

/** The server's own refusal of a request or tool call; reason is its message as it gave it. */
export class McpRefusal extends Refusal {
  constructor(message: string, readonly reason: string) {
    super(message);
  }
}

/** One tool call on Tana's MCP server; resolves the text the tool answered, rejects with a Refusal. */
export interface McpClient {
  call(tool: string, args: Record<string, unknown>, what: string): Promise<string>;
}

export interface McpDeps {
  /** The calling command's name, sent as the MCP clientInfo. */
  name: string;
  fetch: Fetch;
  token: () => Promise<string>;
  url?: string;
  timeoutMs?: number;
}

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
      if (isRecord(body.error)) {
        const reason = String(body.error.message ?? "no reason given");
        throw new McpRefusal(`Tana's MCP server refused the ${what}: ${oneLine(reason)}`, reason);
      }
      return body.result;
    });
  };

  const initialize = async (): Promise<void> => {
    await post(
      { jsonrpc: "2.0", id: nextId++, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: deps.name, version: "1" } } },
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
      if (isRecord(result) && result.isError === true) throw new McpRefusal(`Tana's MCP server refused the ${what}: ${oneLine(text)}`, text);
      return text;
    },
  };
}
