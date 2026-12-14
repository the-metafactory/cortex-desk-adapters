import type { DeskWriteResult } from "./contract";
import { exactUids, pickFolder, type Mailbox } from "./move";
import { messageIds } from "./mail-headers";
import { sentFolders } from "./sent";

export interface Envelope {
  from?: string;
  at?: Date;
}

/** What the history lookup reads beyond a Mailbox: a message's envelope, and the envelopes of the messages that name a Message-ID in In-Reply-To or References. */
export interface HistoryBox extends Mailbox {
  envelopeOf(uid: number): Promise<Envelope | undefined>;
  answersTo(messageId: string): Promise<Envelope[]>;
}

export type HistoryPlace = "inbox" | "archive" | "junk" | "trash";

export interface DeskMailHistoryRequest {
  action: "history";
  account: string;
  messageId: string;
}

/**
 * `found` is true for a message in INBOX or Archive, with its sender, its date (each only when its envelope has one) and `laterAt`,
 * the date of the latest message in INBOX, Archive or Sent that answers it. A message only in Junk or Trash is `found: false`
 * with its `place`; one in none of them has no `place`.
 */
export interface DeskMailHistoryResult extends DeskWriteResult {
  found: boolean;
  place?: HistoryPlace;
  from?: string;
  receivedAt?: string;
  laterAt?: string;
}

/** Whether the In-Reply-To or References header text names exactly this Message-ID; an IMAP header search only matches substrings. */
export const namesMessage = (headers: string | undefined, messageId: string): boolean => messageIds(headers, Infinity).includes(messageId);

async function inFolder<T>(box: Mailbox, folder: string, work: () => Promise<T>): Promise<T> {
  const release = await box.open(folder);
  try {
    return await work();
  } finally {
    release();
  }
}

const locate = (box: HistoryBox, folder: string, messageId: string): Promise<Envelope | undefined> => inFolder(box, folder, async () => {
  const [uid] = await exactUids(box, messageId);
  return uid === undefined ? undefined : (await box.envelopeOf(uid)) ?? {};
});

const answerTimes = (box: HistoryBox, folder: string, messageId: string): Promise<Date[]> =>
  inFolder(box, folder, async () => (await box.answersTo(messageId)).flatMap((envelope) => (envelope.at ? [envelope.at] : [])));

const complete = (envelope: Envelope): boolean => Boolean(envelope.from && envelope.at);

/**
 * Looks a message up by Message-ID, read-only. In INBOX and Archive it reports the message with the date of the latest message in
 * INBOX, Archive or Sent that answers it. A copy with a full envelope is preferred over one without. A message found only in Junk
 * or Trash is reported as not found there, with its place. A search that fails throws, so the command fails instead of reporting
 * "no later reply".
 */
export async function historyOf(req: Omit<DeskMailHistoryRequest, "action">, box: HistoryBox, inbox = "INBOX"): Promise<DeskMailHistoryResult> {
  const boxes = await box.folders();
  const archive = pickFolder(boxes, "archive");
  const places: [HistoryPlace, string][] = [["inbox", inbox], ...(archive ? [["archive", archive] as [HistoryPlace, string]] : [])];
  let original: { place: HistoryPlace; envelope: Envelope } | undefined;
  for (const [place, folder] of places) {
    const envelope = await locate(box, folder, req.messageId);
    if (!envelope) continue;
    if (!original || (!complete(original.envelope) && complete(envelope))) original = { place, envelope };
    if (complete(envelope)) break;
  }
  if (!original) {
    for (const place of ["trash", "junk"] as const) {
      const folder = pickFolder(boxes, place);
      if (folder && (await locate(box, folder, req.messageId))) return { id: req.messageId, found: false, place, message: `The message is in ${place === "trash" ? "Trash" : "Junk"}, not in the ${req.account} inbox or Archive.` };
    }
    return { id: req.messageId, found: false, message: `The message is not in the ${req.account} inbox, Archive, Junk or Trash.` };
  }
  const { from, at } = original.envelope;
  const answers: Date[] = [];
  if (at) for (const folder of [...places.map(([, path]) => path), ...sentFolders(boxes)]) answers.push(...(await answerTimes(box, folder, req.messageId)));
  const later = answers.filter((answered) => at && answered > at).sort((a, b) => b.getTime() - a.getTime())[0];
  return {
    id: req.messageId, found: true, place: original.place, ...(from ? { from } : {}), ...(at ? { receivedAt: at.toISOString() } : {}), ...(later ? { laterAt: later.toISOString() } : {}),
    message: !at ? "The message has no date, so its replies were not checked." : later ? "The message has a later reply." : "The message has no later reply.",
  };
}
