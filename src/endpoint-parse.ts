import { isIP } from "node:net";
import { extractJson, validateParse } from "./parse";
import type { DeskParseResult, ParseInput } from "./contract";

export type EndpointOptions = { baseUrl: string; model: string; key?: string; timeoutMs?: number };

/** Parses through an OpenAI-compatible /chat/completions endpoint; throws on any HTTP error or unusable answer. */
export async function endpointParse(req: ParseInput, options: EndpointOptions, fetchImpl: typeof fetch = fetch): Promise<DeskParseResult> {
  const url = new URL(`${options.baseUrl.replace(/\/+$/, "")}/chat/completions`);
  const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || (isIP(url.hostname) === 4 && url.hostname.startsWith("127."));
  if (options.key !== undefined && url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("bearer tokens require HTTPS except on loopback HTTP endpoints");
  }
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options.key !== undefined) headers.authorization = `Bearer ${options.key}`;
  const response = await fetchImpl(url.href, {
    method: "POST",
    redirect: "error",
    headers,
    body: JSON.stringify({ model: options.model, messages: [{ role: "system", content: req.messages.system }, { role: "user", content: req.messages.user }] }),
    signal: AbortSignal.timeout(options.timeoutMs ?? 120_000),
  });
  if (!response.ok) throw new Error(`endpoint answered HTTP ${response.status}`);
  let body: unknown;
  try { body = await response.json(); } catch { throw new Error("endpoint answered invalid JSON"); }
  const content = (body as { choices?: { message?: { content?: unknown } }[] } | null)?.choices?.[0]?.message?.content;
  if (typeof content !== "string") throw new Error("endpoint answer has no message content");
  return validateParse(extractJson(content), req);
}
