import type { DeskWriteResult } from "./contract";
import { exactUids, pickFolder, type DeskMailHistoryRequest, type Mailbox } from "./move";
import { sentFolders } from "./sent";

/** What the history lookup reads beyond a Mailbox: a message's sender and date, and the messages that answer a Message-ID. */
export interface HistoryBox extends Mailbox {
  envelopeOf(uid: number): Promise<{ from?: string; at?: Date } | undefined>;
  replyUids(messageId: string): Promise<number[]>;
}

/** The original's sender and date, and `laterAt`, the date of the latest message in INBOX, Archive or Sent that answers it. */
export interface DeskMailHistoryResult extends DeskWriteResult {
  found: boolean;
  from?: string;
  receivedAt?: string;
  laterAt?: string;
}

async function foundIn(box: HistoryBox, folder: string, messageId: string): Promise<{ from?: string; at?: Date } | undefined> {
  const release = await box.open(folder);
  try {
    const [uid] = await exactUids(box, messageId);
    return uid === undefined ? undefined : (await box.envelopeOf(uid)) ?? {};
  } finally {
    release();
  }
}

async function answerTimes(box: HistoryBox, folder: string, messageId: string): Promise<Date[]> {
  const release = await box.open(folder);
  try {
    const times: Date[] = [];
    for (const uid of await box.replyUids(messageId)) {
      const at = (await box.envelopeOf(uid))?.at;
      if (at) times.push(at);
    }
    return times;
  } finally {
    release();
  }
}

/**
 * Looks a message up by Message-ID, read-only, in INBOX and Archive, and reports its sender and date together with the date of
 * the latest message in INBOX, Archive or Sent that answers it (In-Reply-To or References). A message in neither is `found: false`.
 */
export async function historyOf(req: Omit<DeskMailHistoryRequest, "action">, box: HistoryBox, inbox = "INBOX"): Promise<DeskMailHistoryResult> {
  const boxes = await box.folders();
  const archive = pickFolder(boxes, "archive");
  const places = [inbox, ...(archive ? [archive] : [])];
  let original: { from?: string; at?: Date } | undefined;
  for (const folder of places) {
    original = await foundIn(box, folder, req.messageId);
    if (original) break;
  }
  if (!original?.at || !original.from) return { id: req.messageId, found: false, message: `The message is not in the ${req.account} inbox or Archive.` };
  const answers: Date[] = [];
  for (const folder of [...places, ...sentFolders(boxes)]) answers.push(...(await answerTimes(box, folder, req.messageId)));
  const later = answers.filter((at) => at > original.at!).sort((a, b) => b.getTime() - a.getTime())[0];
  return { id: req.messageId, found: true, from: original.from, receivedAt: original.at.toISOString(), ...(later ? { laterAt: later.toISOString() } : {}), message: later ? "The message has a later reply." : "The message has no later reply." };
}
