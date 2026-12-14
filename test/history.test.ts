import { expect, it } from "bun:test";
import { historyOf, namesMessage, type Envelope, type HistoryBox } from "../src/history";
import { readMoveRequest, type Folder } from "../src/move";

const ID = "old@example.org";
const FOLDERS: Folder[] = [
  { path: "INBOX", name: "INBOX", specialUse: "\\Inbox" },
  { path: "Archive", name: "Archive", specialUse: "\\Archive" },
  { path: "Sent", name: "Sent", specialUse: "\\Sent" },
  { path: "Junk", name: "Junk", specialUse: "\\Junk" },
  { path: "Trash", name: "Trash", specialUse: "\\Trash" },
];

interface Stored { id: string; envelope: Envelope; refs?: string[] }

function fakeBox(boxes: Record<string, Record<number, Stored>>, failSearch = false) {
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
    envelopeOf: async (uid) => boxes[current]?.[uid]?.envelope,
    answersTo: async (id) => {
      if (failSearch) throw new Error("The reply search failed.");
      return Object.values(boxes[current] ?? {}).filter((m) => m.refs?.includes(id)).map((m) => m.envelope);
    },
  };
  return { box, opened };
}

const stored = (id: string, from: string, at: string, refs?: string[]): Stored => ({ id: `<${id}>`, envelope: { from, at: new Date(at) }, ...(refs ? { refs } : {}) });
const original = stored(ID, "ada@example.org", "2026-11-10T08:00:00.000Z");
const req = { account: "work", messageId: ID };

it("finds an original in Archive that left INBOX and reports no later reply", async () => {
  const f = fakeBox({ INBOX: {}, Archive: { 4: original }, Sent: {} });
  const result = await historyOf(req, f.box);
  expect(result).toMatchObject({ id: ID, found: true, place: "archive", from: "ada@example.org", receivedAt: "2026-11-10T08:00:00.000Z" });
  expect(result.laterAt).toBeUndefined();
});

it("reports the latest later answer from INBOX, Archive or Sent, and ignores earlier ones", async () => {
  const f = fakeBox({
    INBOX: { 1: original, 2: stored("r1@example.org", "bob@example.org", "2026-11-11T08:00:00.000Z", [ID]) },
    Archive: { 5: stored("r0@example.org", "bob@example.org", "2026-11-09T08:00:00.000Z", [ID]) },
    Sent: { 9: stored("mine@example.org", "me@example.org", "2026-11-12T08:00:00.000Z", [ID, "r1@example.org"]) },
  });
  expect(await historyOf(req, f.box)).toMatchObject({ found: true, laterAt: "2026-11-12T08:00:00.000Z" });
});

it("reports a located message with a partial envelope as found, and prefers a full copy in Archive", async () => {
  const partial: Stored = { id: `<${ID}>`, envelope: {} };
  const only = fakeBox({ INBOX: { 1: partial }, Archive: {}, Sent: {} });
  const result = await historyOf(req, only.box);
  expect(result).toMatchObject({ found: true, place: "inbox" });
  expect(result.from).toBeUndefined();
  expect(result.receivedAt).toBeUndefined();
  expect(result.message).toBe("The message has no date, so its replies were not checked.");
  expect(result.laterAt).toBeUndefined();
  const both = fakeBox({ INBOX: { 1: partial }, Archive: { 4: original } });
  expect(await historyOf(req, both.box)).toMatchObject({ found: true, place: "archive", from: "ada@example.org" });
});

it("does not claim there is no later reply when the original has no date and the reply search was skipped", async () => {
  const undated: Stored = { id: `<${ID}>`, envelope: { from: "ada@example.org" } };
  const f = fakeBox({ INBOX: { 1: undated, 2: stored("r1@example.org", "bob@example.org", "2026-11-11T08:00:00.000Z", [ID]) } });
  const result = await historyOf(req, f.box);
  expect(result).toMatchObject({ found: true, from: "ada@example.org" });
  expect(result.receivedAt).toBeUndefined();
  expect(result.message).not.toContain("no later reply");
});

it("reports not found for a message in neither INBOX nor Archive, and names Trash or Junk when it is there", async () => {
  expect(await historyOf(req, fakeBox({ INBOX: {}, Archive: {}, Trash: { 3: original } }).box)).toMatchObject({ id: ID, found: false, place: "trash" });
  expect(await historyOf(req, fakeBox({ Junk: { 3: original } }).box)).toMatchObject({ found: false, place: "junk" });
  const nowhere = await historyOf(req, fakeBox({ INBOX: {}, Archive: {} }).box);
  expect(nowhere.found).toBe(false);
  expect(nowhere.place).toBeUndefined();
  const f = fakeBox({ INBOX: { 1: original } });
  await historyOf(req, f.box);
  expect(f.opened).not.toContain("Trash");
});

it("fails, instead of reporting no later reply, when the reply search fails", async () => {
  await expect(historyOf(req, fakeBox({ INBOX: { 1: original } }, true).box)).rejects.toThrow("The reply search failed.");
});

it("counts a header as naming a message only for the exact Message-ID, not a longer one that contains it", () => {
  expect(namesMessage("In-Reply-To: <gold@example.org>\r\nReferences: <a@x> <gold@example.org>", ID)).toBe(false);
  expect(namesMessage("References: <a@x> <old@example.org.evil> ", ID)).toBe(false);
  expect(namesMessage("References: <a@x> <old@example.org> <z@x>", ID)).toBe(true);
  expect(namesMessage("In-Reply-To: <old@example.org>", ID)).toBe(true);
  expect(namesMessage(undefined, ID)).toBe(false);
});

it("reads a history request and refuses a malformed one", () => {
  expect(readMoveRequest(JSON.stringify({ action: "history", account: "work", messageId: `<${ID}>` }))).toEqual({ action: "history", ...req });
  expect(() => readMoveRequest(JSON.stringify({ action: "history", account: "work" }))).toThrow("The request has no valid Message-ID.");
});
