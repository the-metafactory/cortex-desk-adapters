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

async function exactInFolder(box: DetailBox, messageId: string, readMetadata = false): Promise<ReadMessage[]> {
  const uids = await box.messageIdCandidates(messageId);
  if (!uids.length) return [];
  if (uids.length > 200) throw new Error("Too many Message-ID candidates");
  const messages = await box.fetch(uids, {
    envelope: true,
    ...(readMetadata ? { bodyStructure: true, internalDate: true, headers: ["references"] } : {}),
  });
  return messages.filter(({ envelope }) => envelope?.messageId === messageId || envelope?.messageId === `<${messageId}>`);
}

interface DetailPart extends StructureNode {
  dispositionParameters?: { filename?: string };
  id?: string;
  parameters?: { name?: string; start?: string };
  childNodes?: DetailPart[];
}

interface BodyRead {
  text: string;
  html: boolean;
}

async function readBody(box: DetailBox, message: ReadMessage) {
  let remaining = BODY_BYTES;
  let truncated = false;

  async function readPart(node: DetailPart | undefined): Promise<BodyRead[]> {
    if (!node || node.disposition?.toLowerCase() === "attachment" || node.dispositionParameters?.filename || node.parameters?.name) return [];
    const type = node.type.toLowerCase();
    const children = node.childNodes ?? [];
    if (type === "multipart/alternative") {
      const plain = children.filter(child => child.type.toLowerCase() === "text/plain");
      const fallback = children.filter(child => child.type.toLowerCase() !== "text/plain").reverse();
      for (const alternative of [...plain, ...fallback]) {
        const parts = await readPart(alternative);
        if (parts.length || truncated) return parts;
      }
      return [];
    }
    if (type === "multipart/related") {
      const start = node.parameters?.start;
      return readPart(start ? children.find(child => child.id === start) : children[0]);
    }
    if (type.startsWith("multipart/")) {
      const parts: BodyRead[] = [];
      for (const child of children) parts.push(...await readPart(child));
      return parts;
    }
    const html = type === "text/html";
    if (!html && type !== "text/plain") return [];
    if (remaining <= 0) {
      truncated = true;
      return [];
    }

    const raw = await box.text(message.uid, node.part ?? "1", remaining + 1);
    remaining -= Buffer.byteLength(raw);
    truncated ||= remaining < 0 || (html && raw.length > HTML_TEXT_MAX);
    const normalized = (html ? htmlText(raw).replace(/\n[ \t\n]*\n/g, "\n\n") : raw)
      .replace(/\r\n?/g, "\n")
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
      .trim();
    return normalized ? [{ text: normalized, html }] : [];
  }

  const parts = await readPart(message.bodyStructure as DetailPart | undefined);
  if (!parts.length) return undefined;
  const combined = parts.map(part => part.text).join("\n\n");
  const body = truncated || parts.some(part => part.html) ? { text: combined } : splitQuote(combined);
  return {
    text: body.text.slice(0, TEXT_LIMIT),
    ...(body.quoted ? { quoted: body.quoted.slice(0, TEXT_LIMIT) } : {}),
    truncated: truncated || body.text.length > TEXT_LIMIT || (body.quoted?.length ?? 0) > TEXT_LIMIT,
  };
}

function searchPlaces(folders: Awaited<ReturnType<DetailBox["folders"]>>, inbox: string): Map<string, Place> {
  const archive = folderByUse(folders, "\\Archive", ARCHIVE_NAMES);
  const paths = new Map<string, Place>([["INBOX", "inbox"]]);
  if (inbox.toUpperCase() !== "INBOX") paths.set(inbox, "inbox");
  if (archive && !paths.has(archive)) paths.set(archive, "archive");
  for (const path of sentFolders(folders)) if (!paths.has(path)) paths.set(path, "sent");
  return paths;
}

export async function readMailDetail(box: DetailBox, request: Request, inbox = "INBOX"): Promise<Result> {
  const identity = { account: request.account, messageId: request.messageId };
  const paths = searchPlaces(await box.folders(), inbox);

  let match: { path: string; place: Place } | undefined;
  for (const [path, place] of paths) {
    const exact = await box.inFolder(path, () => exactInFolder(box, request.messageId));
    if (exact.length > 1 || (exact.length === 1 && match)) return { ...identity, status: "unknown" };
    if (exact.length === 1) match = { path, place };
  }
  if (!match) return { ...identity, status: "missing" };
  const { path, place } = match;
  return box.inFolder(path, async () => {
    const exact = await exactInFolder(box, request.messageId, true);
    const [message] = exact;
    if (!message || exact.length !== 1) return { ...identity, status: "unknown" };
    const envelope = message.envelope;
    const from = address(envelope?.from?.[0])?.address;
    const date = envelope?.date ?? (place === "sent" || !message.internalDate ? undefined : new Date(message.internalDate));
    if (!from || !date || !Number.isFinite(date.getTime())) return { ...identity, status: "unknown" };

    const body = await readBody(box, message);
    if (!body) return { ...identity, status: "failed" };
    const to = [...new Set([...(envelope?.to ?? []), ...(envelope?.cc ?? [])]
      .flatMap(recipient => address(recipient)?.address ?? []))].slice(0, 100);
    return {
      ...identity, status: "found", place, from, receivedAt: date.toISOString(),
      ...(to.length ? { to } : {}),
      ...body,
      references: referencesOf(request, message),
    };
  });
}

export function detailAnswer(request: Request, answer: Result): Result {
  const validated = MailDetailCommandResultSchema.safeParse(answer);
  return validated.success ? validated.data : { account: request.account, messageId: request.messageId, status: "failed" };
}
