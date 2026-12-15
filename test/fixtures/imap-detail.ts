import { mock } from "bun:test";
import { Readable } from "node:stream";

const date = new Date("2025-02-10T09:00:00Z");
const correspondent = "correspondent@example.test";
const sentId = "sent@example.test";
const first = "Thank you.";
const second = "The second section needs a measured estimate.";
const reply = {
  id: "reply@example.test", from: correspondent, at: new Date(),
  parent: sentId, references: [sentId, "missing@example.test"],
  body: `${first}\r\n\r\n${second}\r\n\r\nOn Monday, Sam wrote:\r\n> Is the estimate ready?`,
};
const sent = { id: sentId, from: "principal@example.test", at: date, to: correspondent, body: "Old Sent note." };
const large = "x".repeat(262_145);
const mixed = {
  type: "multipart/mixed", childNodes: [
    { type: "text/plain", part: "1" }, { type: "image/png", part: "2" }, { type: "text/plain", part: "3" },
  ],
};
const alternative = {
  type: "multipart/alternative", childNodes: [{ type: "text/plain", part: "1" }, { type: "text/html", part: "2" }],
};
const folders = new Map([
  ["INBOX", [
    reply,
    { ...reply, id: "prefix-reply@example.test", body: "Substring mismatch" },
    { ...reply, id: "uncertain@example.test", body: "First\n\n> Quoted line\n\nInline response." },
    { ...reply, id: "large@example.test", body: large },
    { ...reply, id: "ambiguous@example.test" },
    { ...reply, id: "malformed@example.test", malformed: true },
    { ...reply, id: "unsupported@example.test", type: "application/pdf" },
    { ...reply, id: "empty@example.test", body: "" },
    { ...reply, id: "mixed@example.test", structure: mixed, parts: { "1": "First part.", "3": "Later part." } },
    { ...reply, id: "alternative@example.test", structure: alternative, parts: { "1": " ", "2": "<p>HTML fallback.</p>" } },
    { ...reply, id: "preferred@example.test", structure: alternative, parts: { "1": "Plain preferred.", "2": "<p>HTML omitted.</p>" } },
  ]],
  ["Archive", [
    { ...reply, id: "ambiguous@example.test" },
    { ...reply, id: "html@example.test", type: "text/html", body: '<head>hidden</head><p>First &amp; safe.</p><img src="https://invalid.example/pixel"><script>secret()</script><div hidden>invisible</div><p>Second.</p>' },
  ]],
  ["Sent", [sent]],
  ["Trash", [{ ...reply, id: "missing@example.test" }]],
]);

mock.module("imapflow", () => ({
  ImapFlow: class {
    folder = "";
    constructor(private readonly options: { host: string; auth: { user: string } }) {}
    on() {}
    async connect() {
      if (this.options.host !== "fixture.example.test" || this.options.auth.user !== "fixture@example.test") throw new Error("Unexpected fixture account");
    }
    async logout() {}
    close() {}
    async list() {
      return [...folders.keys()].map(path => ({ path, name: path, specialUse: path === "INBOX" ? undefined : `\\${path}` }));
    }
    async getMailboxLock(path: string, options: { readOnly?: boolean }) {
      if (!options.readOnly || path === "Trash") throw new Error("Unexpected folder access");
      this.folder = path;
      return { release() {} };
    }
    async search(query: { header?: { "message-id": string }; seen?: boolean; since?: Date }, options: { uid: boolean }) {
      if (!options.uid) throw new Error("Expected UID search");
      if (query.seen === false) return this.folder === "INBOX" ? [1] : [];
      if (query.since) return this.folder === "INBOX" ? [1] : [];
      const id = query.header?.["message-id"];
      if (!id) throw new Error("Unexpected search");
      if (id === "failed@example.test") return false;
      return (folders.get(this.folder) ?? []).flatMap((item, index) => item.id.includes(id) ? [index + 1] : []);
    }
    async fetchAll(uids: number[], _query: unknown, options: { uid: boolean }) {
      if (!options.uid) throw new Error("Expected UID fetch");
      return uids.flatMap(uid => {
        const item = folders.get(this.folder)?.[uid - 1];
        if (!item) return [];
        return [{
          uid,
          envelope: {
            messageId: "malformed" in item ? `<${item.id}` : `<${item.id}>`, subject: "Fixture exchange", from: [{ address: item.from }], date: item.at,
            ...("to" in item ? { to: [{ address: item.to }] } : {}),
            ...("parent" in item ? { inReplyTo: `<${item.parent}>` } : {}),
          },
          bodyStructure: "structure" in item ? item.structure : { type: "type" in item ? item.type : "text/plain" },
          ...("references" in item ? { headers: Buffer.from(`In-Reply-To: <${item.parent}>\r\nReferences: ${item.references.map(id => `<${id}>`).join(" ")}\r\n`) } : {}),
        }];
      });
    }
    async download(rawUid: string, part: string, options: { uid: boolean; maxBytes: number }) {
      const item = folders.get(this.folder)?.[Number(rawUid) - 1];
      if (!item || !options.uid || /^(ambiguous|prefix-reply|malformed|unsupported)@/.test(item.id)) throw new Error("Unexpected body fetch");
      const parts: Record<string, string | undefined> = "parts" in item ? item.parts : { "1": item.body };
      const body = parts[part];
      if (body === undefined) throw new Error("Unexpected MIME part");
      return { content: Readable.from([Buffer.from(body).subarray(0, options.maxBytes)]) };
    }
  },
}));
