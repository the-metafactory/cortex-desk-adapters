import { MailDetailCommandRequestSchema, MailDetailCommandResultSchema } from "@the-metafactory/cortex/desk-sdk";
import type { z } from "zod";
import { htmlText, HTML_TEXT_MAX } from "./html-text";
import type { ReadBox, ReadMessage } from "./imap";
import type { StructureNode } from "./imap-mail";
import { messageIds } from "./mail-headers";
import { folderByUse } from "./move";
import { address, ARCHIVE_NAMES, isAttribution, sentFolders } from "./sent";

type Request = z.infer<typeof MailDetailCommandRequestSchema>;
type Result = z.infer<typeof MailDetailCommandResultSchema>;
type Place = Extract<Result, { status: "found" }>["place"];

export interface DetailBox extends ReadBox {
  messageIdCandidates(messageId: string): Promise<number[]>;
}

const TEXT_LIMIT = 262_144;
const BODY_BYTES = 1024 * 1024;

function splitQuote(text: string): { text: string; quoted?: string } {
  const lines = text.split("\n");
  let first = lines.length;
  while (first > 0 && /^\s*(?:>|$)/.test(lines[first - 1]!)) first--;
  if (first === 0 || first === lines.length) return { text };
  if (isAttribution(lines[first - 1]!.trim())) first--;
  const current = lines.slice(0, first).join("\n").trimEnd();
  return current ? { text: current, quoted: lines.slice(first).join("\n").trim() } : { text };
}

function referencesOf(request: Request, message: ReadMessage): string[] {
  const references = messageIds(message.headers?.toString("utf8"), 100);
  const rawParent = message.envelope?.inReplyTo;
  const parents = messageIds(rawParent, 2);
  const parent = parents.length === 1 ? parents[0] : parents.length === 0 ? rawParent : undefined;
  const ordered = parent ? [...references.filter(id => id !== parent), parent] : references;
  return ordered.filter(messageId => messageId !== request.messageId &&
    MailDetailCommandRequestSchema.safeParse({ ...request, messageId }).success).slice(-100);
}

async function exactInFolder(box: DetailBox, messageId: string): Promise<ReadMessage[]> {
  const uids = await box.messageIdCandidates(messageId);
  if (!uids.length) return [];
  if (uids.length > 200) throw new Error("Too many Message-ID candidates");
  const messages = await box.fetch(uids, { envelope: true, bodyStructure: true, internalDate: true, headers: ["references"] });
  return messages.filter(({ envelope }) => envelope?.messageId === messageId || envelope?.messageId === `<${messageId}>`);
}

interface DetailPart extends StructureNode {
  dispositionParameters?: { filename?: string };
  parameters?: { name?: string };
  childNodes?: DetailPart[];
}

function bodyPart(node: DetailPart | undefined, type: string): string | undefined {
  if (!node || node.disposition?.toLowerCase() === "attachment" || node.dispositionParameters?.filename || node.parameters?.name) return undefined;
  const mediaType = node.type.toLowerCase();
  if (mediaType === type) return node.part ?? "1";
  if (!mediaType.startsWith("multipart/")) return undefined;
  for (const child of node.childNodes ?? []) {
    const part = bodyPart(child, type);
    if (part) return part;
  }
  return undefined;
}

export async function readMailDetail(box: DetailBox, request: Request, inbox = "INBOX"): Promise<Result> {
  const identity = { account: request.account, messageId: request.messageId };
  const folders = await box.folders();
  const archive = folderByUse(folders, "\\Archive", ARCHIVE_NAMES);
  const paths = new Map<string, Place>([["INBOX", "inbox"]]);
  if (inbox.toUpperCase() !== "INBOX") paths.set(inbox, "inbox");
  if (archive && !paths.has(archive)) paths.set(archive, "archive");
  for (const path of sentFolders(folders)) if (!paths.has(path)) paths.set(path, "sent");

  let match: { path: string; place: Place } | undefined;
  for (const [path, place] of paths) {
    const exact = await box.inFolder(path, () => exactInFolder(box, request.messageId));
    if (exact.length > 1 || (exact.length === 1 && match)) return { ...identity, status: "unknown" };
    if (exact.length === 1) match = { path, place };
  }
  if (!match) return { ...identity, status: "missing" };
  const { path, place } = match;
  return box.inFolder(path, async () => {
    const exact = await exactInFolder(box, request.messageId);
    const [message] = exact;
    if (!message || exact.length !== 1) return { ...identity, status: "unknown" };
    const envelope = message.envelope;
    const from = address(envelope?.from?.[0])?.address;
    const date = envelope?.date ?? (place === "sent" || !message.internalDate ? undefined : new Date(message.internalDate));
    if (!from || !date || !Number.isFinite(date.getTime())) return { ...identity, status: "unknown" };

    const structure = message.bodyStructure as DetailPart | undefined;
    const plain = bodyPart(structure, "text/plain");
    const part = plain ?? bodyPart(structure, "text/html");
    if (!part) return { ...identity, status: "failed" };
    const raw = await box.text(message.uid, part, BODY_BYTES + 1);
    const normalized = (plain ? raw : htmlText(raw))
      .replace(/\r\n?/g, "\n")
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
      .trim();
    if (!normalized) return { ...identity, status: "failed" };
    const body = plain ? splitQuote(normalized) : { text: normalized.replace(/\n[ \t\n]*\n/g, "\n\n") };
    const to = [...new Set([...(envelope?.to ?? []), ...(envelope?.cc ?? [])]
      .flatMap(recipient => address(recipient)?.address ?? []))].slice(0, 100);
    return {
      ...identity, status: "found", place, from, receivedAt: date.toISOString(),
      ...(to.length ? { to } : {}),
      text: body.text.slice(0, TEXT_LIMIT),
      ...(body.quoted ? { quoted: body.quoted.slice(0, TEXT_LIMIT) } : {}),
      truncated: Buffer.byteLength(raw) >= BODY_BYTES || (!plain && raw.length > HTML_TEXT_MAX) ||
        body.text.length > TEXT_LIMIT || (body.quoted?.length ?? 0) > TEXT_LIMIT,
      references: referencesOf(request, message),
    };
  });
}

export function detailAnswer(request: Request, answer: Result): Result {
  const validated = MailDetailCommandResultSchema.safeParse(answer);
  return validated.success ? validated.data : { account: request.account, messageId: request.messageId, status: "failed" };
}
