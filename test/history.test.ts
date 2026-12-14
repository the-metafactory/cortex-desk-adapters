import { expect, it } from "bun:test";
import { historyOf, type HistoryBox } from "../src/history";
import { readMoveRequest, type Folder } from "../src/move";

const ID = "old@example.org";
const FOLDERS: Folder[] = [
  { path: "INBOX", name: "INBOX", specialUse: "\\Inbox" },
  { path: "Archive", name: "Archive", specialUse: "\\Archive" },
  { path: "Sent", name: "Sent", specialUse: "\\Sent" },
  { path: "Trash", name: "Trash", specialUse: "\\Trash" },
];

interface Stored { id: string; from: string; at: string; refs?: string[] }

function fakeBox(boxes: Record<string, Record<number, Stored>>) {
  let current = "";
  const opened: string[] = [];
  const box: HistoryBox = {
    canMove: () => true,
    open: async (path) => { current = path; opened.push(path); return () => undefined; },
    findUids: async (id) => Object.entries(boxes[current] ?? {}).filter(([, m]) => m.id.includes(id)).map(([uid]) => Number(uid)),
    messageIdOf: async (uid) => boxes[current]?.[uid]?.id,
    unread: async () => false,
    folders: async () => FOLDERS,
    move: async () => { throw new Error("history never moves"); },
    envelopeOf: async (uid) => { const m = boxes[current]?.[uid]; return m ? { from: m.from, at: new Date(m.at) } : undefined; },
    replyUids: async (id) => Object.entries(boxes[current] ?? {}).filter(([, m]) => m.refs?.includes(id)).map(([uid]) => Number(uid)),
  };
  return { box, opened };
}

const original: Stored = { id: `<${ID}>`, from: "ada@example.org", at: "2026-11-10T08:00:00.000Z" };
const req = { account: "work", messageId: ID };

it("finds an original in Archive that left INBOX and reports no later reply", async () => {
  const f = fakeBox({ INBOX: {}, Archive: { 4: original }, Sent: {} });
  expect(await historyOf(req, f.box)).toMatchObject({ id: ID, found: true, from: "ada@example.org", receivedAt: "2026-11-10T08:00:00.000Z" });
  expect((await historyOf(req, f.box)).laterAt).toBeUndefined();
});

it("reports the latest later answer from INBOX, Archive or Sent, and ignores earlier ones", async () => {
  const f = fakeBox({
    INBOX: { 1: original, 2: { id: "<r1@example.org>", from: "bob@example.org", at: "2026-11-11T08:00:00.000Z", refs: [ID] } },
    Archive: { 5: { id: "<r0@example.org>", from: "bob@example.org", at: "2026-11-09T08:00:00.000Z", refs: [ID] } },
    Sent: { 9: { id: "<mine@example.org>", from: "me@example.org", at: "2026-11-12T08:00:00.000Z", refs: [ID, "r1@example.org"] } },
  });
  expect(await historyOf(req, f.box)).toMatchObject({ found: true, laterAt: "2026-11-12T08:00:00.000Z" });
});

it("reports gone for a message in neither INBOX nor Archive, and never opens Trash", async () => {
  const f = fakeBox({ INBOX: {}, Archive: {}, Trash: { 3: original } });
  expect(await historyOf(req, f.box)).toMatchObject({ id: ID, found: false });
  expect(f.opened).not.toContain("Trash");
});

it("reads a history request and refuses a malformed one", () => {
  expect(readMoveRequest(JSON.stringify({ action: "history", account: "work", messageId: `<${ID}>` }))).toEqual({ action: "history", ...req });
  expect(() => readMoveRequest(JSON.stringify({ action: "history", account: "work" }))).toThrow("The request has no valid Message-ID.");
});
