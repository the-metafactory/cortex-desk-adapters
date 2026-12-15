import { MailDetailCommandRequestSchema, MailDetailCommandResultSchema, type DeskMailDetailRequest, type DeskMailDetailResult } from "./cortex-contract";
import { htmlText } from "./html-text";
import type { ReadBox } from "./imap";
import { bareMessageId, exactUids, pickFolder, type Mailbox } from "./move";
import { address, isAttribution, sentFolders } from "./sent";
import { Refusal } from "./writers";

export const DETAIL_BYTES = 256 * 1024;
const DETAIL_PART_LIMIT = 50;
const MATCH_LIMIT = 100;

export interface DetailBox extends ReadBox, Pick<Mailbox, "findUids" | "messageIdOf"> {}

export function readDetailRequest(text: string): DeskMailDetailRequest {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new Refusal("The detail request is not valid JSON."); }
  const parsed = MailDetailCommandRequestSchema.safeParse(raw);
  if (!parsed.success) throw new Refusal("The detail request needs an exact account and bare Message-ID.");
  return parsed.data;
}

/** Only a trailing run of explicitly quoted lines can be separated without hiding inline answers. */
export function detailText(body: string): { text: string; quoted?: string } {
  const lines = body.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").split("\n");
  let start = lines.length;
  let quoted = false;
  while (start > 0) {
    const line = lines[start - 1]!.trim();
    if (line && !line.startsWith(">")) break;
    if (line.startsWith(">")) quoted = true;
    start--;
  }
  if (!quoted) return { text: lines.join("\n").trim() };
  if (start > 0 && isAttribution(lines[start - 1]!.trim())) start--;
  return { text: lines.slice(0, start).join("\n").trim(), quoted: lines.slice(start).join("\n").trim() };
}

interface BodyPart {
  part?: string;
  type?: string;
  size?: number;
  disposition?: string;
  parameters?: { name?: string };
  dispositionParameters?: { filename?: string };
  childNodes?: BodyPart[];
}

function parts(node: BodyPart | undefined): BodyPart[] {
  if (!node || node.type?.toLowerCase().startsWith("message/") || node.disposition?.toLowerCase() === "attachment" || node.dispositionParameters?.filename || node.parameters?.name) return [];
  if (node.childNodes?.length) {
    const children = node.childNodes.map(parts);
    if (node.type?.toLowerCase() === "multipart/alternative") {
      return children.find(branch => branch.some(part => part.type?.toLowerCase() === "text/plain"))
        ?? children.find(branch => branch.length > 0) ?? [];
    }
    return children.flat();
  }
  return ["text/plain", "text/html"].includes(node.type?.toLowerCase() ?? "") ? [node] : [];
}

async function readParts(uid: number, selected: BodyPart[], box: DetailBox) {
  const chunks: string[] = [];
  let used = 0;
  let truncated = selected.length > DETAIL_PART_LIMIT;
  for (const part of selected.slice(0, DETAIL_PART_LIMIT)) {
    const separatorBytes = chunks.length ? 2 : 0;
    const remaining = DETAIL_BYTES - used - separatorBytes;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const bytes = Buffer.from(await box.text(uid, part.part ?? "1", remaining + 1));
    // Encoded size can overestimate decoded size; flag a possibly clipped decoder too.
    truncated ||= bytes.length > remaining || (part.size ?? 0) > remaining;
    used += Math.min(bytes.length, remaining);
    const bounded = new TextDecoder().decode(bytes.subarray(0, remaining), { stream: true });
    const text = (part.type?.toLowerCase() === "text/html"
      ? htmlText(bounded).replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, "\n\n") : bounded).trim();
    if (text) {
      used += separatorBytes;
      chunks.push(text);
    }
  }
  return { ...detailText(chunks.join("\n\n")), truncated };
}

function referencesOf(raw: string): string[] {
  const fields = raw.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/);
  const ids = (name: string) => fields.filter(line => line.toLowerCase().startsWith(`${name}:`))
    .flatMap(line => [...line.matchAll(/<([^<>\s]{1,998})>/g)].map(match => match[1]!));
  // Closest ancestors last; In-Reply-To is the direct parent even if References omitted it.
  const parents = new Set(ids("in-reply-to"));
  return [...new Set(ids("references").filter(id => !parents.has(id))), ...parents].slice(-100);
}

/** Reads exactly one message in this account's Inbox, Archive or Sent; no time-window or topic search. */
export async function detailOf(req: DeskMailDetailRequest, box: DetailBox, inbox = "INBOX"): Promise<DeskMailDetailResult> {
  const target = { account: req.account, messageId: req.messageId };
  try {
    const boxes = await box.folders();
    const archive = pickFolder(boxes, "archive");
    type Place = "inbox" | "archive" | "sent";
    const folders = new Map<string, Place>([
      ...sentFolders(boxes).map(path => [path, "sent"] as const),
      ...(archive ? [[archive, "archive"] as const] : []),
      [inbox, "inbox"],
    ]);
    const matches: { path: string; place: Place; uid: number }[] = [];
    for (const [path, place] of folders) {
      const uids = await box.inFolder(path, async () => {
        const found = await box.findUids(req.messageId);
        if (found.length > MATCH_LIMIT) return undefined;
        return exactUids({ findUids: async () => found, messageIdOf: uid => box.messageIdOf(uid) }, req.messageId);
      });
      if (!uids) return { ...target, status: "unknown" };
      matches.push(...uids.map(uid => ({ path, place, uid })));
      if (matches.length > 1) return { ...target, status: "unknown" };
    }
    const only = matches[0];
    if (!only) return { ...target, status: "missing" };
    return await box.inFolder(only.path, async () => {
      const [message] = await box.fetch([only.uid], { envelope: true, bodyStructure: true, headers: ["in-reply-to", "references"] });
      // Recheck after reopening: a moved/expunged message must never become another message's body.
      if (!message) return { ...target, status: "missing" };
      if (message.uid !== only.uid || bareMessageId(message.envelope?.messageId ?? "") !== req.messageId) return { ...target, status: "unknown" };
      const envelope = message.envelope;
      const from = address(envelope?.from?.[0]);
      const available = parts(message.bodyStructure as BodyPart | undefined);
      if (!from || !envelope?.date || !available.length) return { ...target, status: "unknown" };
      const text = await readParts(only.uid, available, box);
      const result = MailDetailCommandResultSchema.safeParse({
        ...target, status: "found", place: only.place, from: from.address,
        to: [...new Set([...(envelope.to ?? []), ...(envelope.cc ?? [])].flatMap(value => address(value)?.address ?? []))].slice(0, 100),
        receivedAt: envelope.date.toISOString(), ...text,
        references: referencesOf(message.headers?.toString("utf8") ?? ""),
      });
      return result.success ? result.data : { ...target, status: "unknown" };
    });
  } catch {
    // Provider diagnostics can contain bodies, account values or credentials. Never forward them.
    return { ...target, status: "failed" };
  }
}
