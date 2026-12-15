#!/usr/bin/env bun
/**
 * desk-mail: recent mail from the `email` CLI as Desk items.
 * Usage: desk-mail --account work --account personal [--days 3] [--limit 40] [--bodies 15] [--authserv mx.example.org]...
 * Bodies are fetched read-only (no --mark-read) for the newest --bodies listed messages, read or unread, and the newest --bodies unread ones; a message with no plain-text body
 * is read again with --html and its first paragraph taken from the HTML's visible text. Headers (List-Id, List-Unsubscribe,
 * Authentication-Results, Reply-To, In-Reply-To) are read over IMAP with BODY.PEEK; without them the mail is listed as before.
 * For the newest --bodies unread messages, the links of the HTML body whose text names a host are read with BODY.PEEK too.
 * With --sent, the account's sent mail of the last --sent-days days (default 14, newest --sent-limit, default 40) is
 * listed too, with replies found in INBOX and the archive. Up to --bodies additional listed INBOX replies get body text.
 * For every listed message, read or unread, a text/calendar part that holds a meeting request becomes the item's
 * `invitation`, unless the account's Sent folders hold an iTIP REPLY for it (same UID, SEQUENCE at least as new) or the
 * event is over. The look-back covers the longer of --days and --invite-days (default 14, at most 60): Sent for
 * replies, and INBOX mail that --days and --limit did not list, read only for its invitation: at most the newest --invite-scan messages (default 200, at most 1000) are scanned, and at most
 * --invite-limit mails (default 10, at most 50) with an open invitation are added. No other older mail is listed.
 * Each account's junk folder (the one desk-mail-move uses) is listed read-only: the newest 20 messages of the last 7 days
 * become the output's `junk`, without bodies. An account whose junk cannot be read is named in `problems` and adds none.
 */
import { parseArgs } from "node:util";
import { bodyTargets, unreadTargets, toDeskMail, readMailPreview, type EmailListEntry } from "../../src/mail";
import type { DeskMailHeaders, DeskMailInvitation, DeskMailLink, DeskSourceMail, DeskSourceSentMail } from "../../src/cortex-contract";
import type { DeskSourceOutput } from "../../src/contract";
import { errorText, readHeaders, readInvitations, readLinks, readLookback, readSent } from "../../src/imap";
import { accountAddresses } from "../../src/smtp";
import { withMailbox } from "../../src/imap";
import { readJunk } from "../src/junk";
import { bareMessageId } from "../../src/move";
import { invitationOpen, LOOKBACK, lookbackItems, type LookbackCandidate } from "../../src/invitation-lookback";

const { values } = parseArgs({
  options: {
    account: { type: "string", multiple: true, default: ["work"] },
    days: { type: "string", default: "3" },
    limit: { type: "string", default: "40" },
    bodies: { type: "string", default: "15" },
    authserv: { type: "string", multiple: true, default: [] },
    sent: { type: "boolean", default: false },
    "sent-days": { type: "string", default: "14" },
    "sent-limit": { type: "string", default: "40" },
    "invite-days": { type: "string", default: String(LOOKBACK.days) },
    "invite-scan": { type: "string", default: String(LOOKBACK.scan) },
    "invite-limit": { type: "string", default: String(LOOKBACK.limit) },
  },
});

const whole = (raw: string | undefined, name: string, max: number): number => {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) {
    process.stderr.write(`desk-mail: --${name} must be a whole number from 1 to ${max}.\n`);
    process.exit(1);
  }
  return n;
};
const sentDays = values.sent ? whole(values["sent-days"], "sent-days", 90) : 0;
const sentLimit = values.sent ? whole(values["sent-limit"], "sent-limit", 200) : 0;
const inviteDays = whole(values["invite-days"], "invite-days", LOOKBACK.maxDays);
const inviteScan = whole(values["invite-scan"], "invite-scan", LOOKBACK.maxScan);
const inviteLimit = whole(values["invite-limit"], "invite-limit", LOOKBACK.maxLimit);
const DAY_MS = 86_400_000;
const lookbackDays = Math.max(inviteDays, Number(values.days ?? "3") || 0);

async function run(args: string[]): Promise<string> {
  const proc = Bun.spawn(["email", ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  if (code !== 0) throw new Error(`email ${args[0]} exited ${code}`);
  return out;
}

const items: (DeskSourceMail | DeskSourceSentMail)[] = [];
const junk: DeskSourceMail[] = [];
const problems: string[] = [];
let junkRead = false;
for (const account of values.account ?? []) {
  const listed = JSON.parse(await run(["list", "-a", account, "-s", values.days ?? "3", "-l", values.limit ?? "40", "-o", "json"])) as EmailListEntry[];
  const warn = (line: string): void => void process.stderr.write(`desk-mail: ${account}: ${line}\n`);
  const sent: DeskSourceSentMail[] = [];
  if (values.sent) {
    try {
      sent.push(...(await readSent(account, { days: sentDays, limit: sentLimit, warn })));
    } catch (err) {
      warn(`sent mail was not read: ${errorText(err)}`);
    }
  }
  const replies = new Set(sent.flatMap(m => (m.replies ?? []).map(reply => reply.id)));
  const unread = unreadTargets(listed, Number(values.bodies));
  const previews = new Map<number, Awaited<ReturnType<typeof readMailPreview>>>();
  for (const m of bodyTargets(listed, Number(values.bodies), replies)) {
    try {
      previews.set(m.uid, await readMailPreview(run, account, m.uid, m.subject));
    } catch {
      warn(`Could not read body of UID ${m.uid}, using the listing snippet.`);
    }
  }
  const orEmpty = <V>(what: string) => (err: unknown): Map<number, V> => {
    warn(`${what} were not read: ${errorText(err)}`);
    return new Map();
  };
  const self = await accountAddresses(account).catch(() => []);
  const now = Date.now();
  const linksRead = readLinks(account, unread.map((m) => m.uid), { warn }).catch(orEmpty<DeskMailLink[]>("links"));
  const invitationsRead = readInvitations(account, listed.map((m) => m.uid), self, { warn }).catch(orEmpty<DeskMailInvitation>("invitations"));
  const lookback = await readLookback(account, { since: new Date(now - lookbackDays * DAY_MS), scan: inviteScan, skip: new Set(listed.map((m) => m.uid)), self, warn }).catch((err: unknown) => {
    warn(`older invitations and invitation replies were not read: ${errorText(err)}`);
    return { replies: new Map<string, number>(), candidates: [] as LookbackCandidate[] };
  });
  const older = lookbackItems(lookback.candidates, { account, listed: new Set(listed.map((m) => bareMessageId(m.messageId))), replies: lookback.replies, now, limit: inviteLimit });
  const [headers, links, invitations] = await Promise.all([
    readHeaders(account, [...listed.map((m) => m.uid), ...older.map((o) => o.uid)], { trustedAuthserv: values.authserv }).catch(orEmpty<DeskMailHeaders>("headers")),
    linksRead,
    invitationsRead,
  ]);
  for (const m of listed) {
    const preview = previews.get(m.uid);
    const item = toDeskMail(m, account, preview?.firstParagraph ?? m.snippet);
    const h = headers.get(m.uid);
    const l = links.get(m.uid);
    const found = invitations.get(m.uid);
    const invitation = found && invitationOpen(found, lookback.replies, now) ? found : undefined;
    items.push({ ...item, ...(preview?.firstParagraphIsReply ? { firstParagraphIsReply: true } : {}), ...(h ? { headers: h } : {}), ...(l ? { links: l } : {}), ...(invitation ? { invitation } : {}) });
  }
  for (const o of older) {
    const h = headers.get(o.uid);
    items.push({ ...o.mail, ...(h ? { headers: h } : {}) });
  }
  try {
    junk.push(...(await readJunk(run, () => withMailbox(account, (box) => box.folders()), account)));
    junkRead = true;
  } catch (err) {
    problems.push(`${account}: junk mail was not read: ${errorText(err)}`);
    warn(`junk mail was not read: ${errorText(err)}`);
  }
  items.push(...sent);
}

const output: DeskSourceOutput = { capabilities: ["attention"], items, ...(junkRead ? { junk } : {}), ...(problems.length ? { problems } : {}) };
process.stdout.write(JSON.stringify(output));
