import { MailDetailCommandRequestSchema, MailDetailCommandResultSchema, type DeskMailDetailRequest, type DeskMailDetailResult } from "./cortex-contract";
import { htmlText } from "./html-text";
import type { ReadBox, ReadMessage } from "./imap";
import { folderByUse, type Mailbox } from "./move";
import { address, ARCHIVE_NAMES, isAttribution, sentFolders } from "./sent";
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
  const text = lines.slice(0, start).join("\n").trim();
  return text ? { text, quoted: lines.slice(start).join("\n").trim() } : { text: lines.join("\n").trim() };
}

interface BodyPart {
  part?: string;
  type?: string;
  size?: number;
  disposition?: string;
  parameters?: { name?: string; start?: string };
  id?: string;
  dispositionParameters?: { filename?: string };
  childNodes?: BodyPart[];
}

async function readParts(uid: number, node: BodyPart | undefined, box: DetailBox) {
  const chunks: string[] = [];
  let used = 0;
  let downloads = 0;
  let truncated = false;
  let html = false;
  async function readPart(part: BodyPart | undefined): Promise<void> {
    if (!part || part.type?.toLowerCase().startsWith("message/") || part.disposition?.toLowerCase() === "attachment" || part.dispositionParameters?.filename || part.parameters?.name) return;
    const type = part.type?.toLowerCase();
    const children = part.childNodes ?? [];
    if (type === "multipart/alternative") {
      const plain = children.filter(child => child.type?.toLowerCase() === "text/plain");
      const fallback = children.filter(child => child.type?.toLowerCase() !== "text/plain").reverse();
      for (const alternative of [...plain, ...fallback]) {
        const count = chunks.length;
        await readPart(alternative);
        if (chunks.length > count || truncated) return;
      }
      return;
    }
    if (type === "multipart/related") {
      await readPart(part.parameters?.start ? children.find(child => child.id === part.parameters?.start) : children[0]);
      return;
    }
    if (children.length) {
      for (const child of children) await readPart(child);
      return;
    }
    if (type !== "text/plain" && type !== "text/html") return;
    const separatorBytes = chunks.length ? 2 : 0;
    const remaining = DETAIL_BYTES - used - separatorBytes;
    if (remaining <= 0 || downloads >= DETAIL_PART_LIMIT) {
      truncated = true;
      return;
    }
    downloads++;
    const bytes = Buffer.from(await box.text(uid, part.part ?? "1", remaining + 1));
    // Encoded size can overestimate decoded size; flag a possibly clipped decoder too.
    truncated ||= bytes.length > remaining || (part.size ?? 0) > remaining;
    used += Math.min(bytes.length, remaining);
    const bounded = new TextDecoder().decode(bytes.subarray(0, remaining), { stream: true });
    html ||= type === "text/html";
    const text = (type === "text/html"
      ? htmlText(bounded).replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, "\n\n") : bounded).trim();
    if (text) {
      used += separatorBytes;
      chunks.push(text);
    }
  }
  await readPart(node);
  if (!chunks.length) return undefined;
  const combined = chunks.join("\n\n");
  const normalized = combined.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  return { ...(html || truncated ? { text: normalized } : detailText(normalized)), truncated };
}

function referencesOf(req: DeskMailDetailRequest, message: ReadMessage): string[] {
  const raw = message.headers?.toString("utf8") ?? "";
  const fields = raw.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/);
  const ids = (name: string) => fields.filter(line => line.toLowerCase().startsWith(`${name}:`))
    .flatMap(line => [...line.matchAll(/<([^<>\s]{1,998})>/g)].map(match => match[1]!));
  // Closest ancestors last; In-Reply-To is the direct parent even if References omitted it.
  const headerParents = ids("in-reply-to");
  const envelopeParent = message.envelope?.inReplyTo;
  const parents = new Set(headerParents.length ? headerParents : envelopeParent ? [envelopeParent.replace(/^<([^<>]+)>$/, "$1")] : []);
  return [...new Set(ids("references").filter(id => !parents.has(id))), ...parents].filter(messageId => messageId !== req.messageId && MailDetailCommandRequestSchema.safeParse({ ...req, messageId }).success).slice(-100);
}

async function exactInFolder(box: DetailBox, messageId: string): Promise<number[] | undefined> {
  const found = await box.findUids(messageId);
  if (found.length > MATCH_LIMIT) return undefined;
  const exact: number[] = [];
  for (const uid of found) {
    const id = await box.messageIdOf(uid);
    if (id === messageId || id === `<${messageId}>`) exact.push(uid);
  }
  return exact;
}

/** Reads exactly one message in this account's Inbox, Archive or Sent; no time-window or topic search. */
export async function readMailDetail(req: DeskMailDetailRequest, box: DetailBox, inbox = "INBOX"): Promise<DeskMailDetailResult> {
  const target = { account: req.account, messageId: req.messageId };
  const boxes = await box.folders();
  const archive = folderByUse(boxes, "\\Archive", ARCHIVE_NAMES);
  type Place = "inbox" | "archive" | "sent";
  const folders = new Map<string, Place>([
    ...sentFolders(boxes).map(path => [path, "sent"] as const),
    ...(archive ? [[archive, "archive"] as const] : []),
    ["INBOX", "inbox"],
    ...(inbox.toUpperCase() === "INBOX" ? [] : [[inbox, "inbox"] as const]),
  ]);
  const matches: { path: string; place: Place; uid: number }[] = [];
  for (const [path, place] of folders) {
    const uids = await box.inFolder(path, () => exactInFolder(box, req.messageId));
    if (!uids) return { ...target, status: "unknown" };
    matches.push(...uids.map(uid => ({ path, place, uid })));
    if (matches.length > 1) return { ...target, status: "unknown" };
  }
  const only = matches[0];
  if (!only) return { ...target, status: "missing" };
  return await box.inFolder(only.path, async () => {
    const current = await exactInFolder(box, req.messageId);
    if (!current || current.length > 1) return { ...target, status: "unknown" };
    if (!current.length) return { ...target, status: "missing" };
    if (current[0] !== only.uid) return { ...target, status: "unknown" };
    const [message] = await box.fetch([only.uid], { envelope: true, bodyStructure: true, internalDate: true, headers: ["in-reply-to", "references"] });
    // Recheck after reopening: a moved/expunged message must never become another message's body.
    if (!message) return { ...target, status: "missing" };
    if (message.uid !== only.uid || (message.envelope?.messageId !== req.messageId && message.envelope?.messageId !== `<${req.messageId}>`)) return { ...target, status: "unknown" };
    const envelope = message.envelope;
    const from = address(envelope?.from?.[0]);
    const date = envelope?.date ?? (only.place === "sent" || !message.internalDate ? undefined : new Date(message.internalDate));
    if (!from || !date || !Number.isFinite(date.getTime())) return { ...target, status: "unknown" };
    const text = await readParts(only.uid, message.bodyStructure as BodyPart | undefined, box);
    if (!text) return { ...target, status: "failed" };
    const result = MailDetailCommandResultSchema.safeParse({
      ...target, status: "found", place: only.place, from: from.address,
      to: [...new Set([...(envelope.to ?? []), ...(envelope.cc ?? [])].flatMap(value => address(value)?.address ?? []))].slice(0, 100),
      receivedAt: date.toISOString(), ...text,
      references: referencesOf(req, message),
    });
    return result.success ? result.data : { ...target, status: "failed" };
  });
}

export async function detailOf(req: DeskMailDetailRequest, box: DetailBox, inbox = "INBOX"): Promise<DeskMailDetailResult> {
  try {
    return await readMailDetail(req, box, inbox);
  } catch {
    // Provider diagnostics can contain bodies, account values or credentials. Never forward them.
    return { account: req.account, messageId: req.messageId, status: "failed" };
  }
}
