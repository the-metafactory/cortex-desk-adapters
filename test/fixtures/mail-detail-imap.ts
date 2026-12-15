import { mock } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
import { Readable } from "node:stream";

// Synthetic command-test transport. Never contacts a server or records body/credential values.
const fixture = JSON.parse(readFileSync(process.env.DETAIL_FIXTURE!, "utf8"));
const log = (event: string, value: unknown) => appendFileSync(process.env.DETAIL_LOG!, `${JSON.stringify({ event, value })}\n`);
globalThis.fetch = Object.assign(async () => { log("remote", null); throw new Error("Remote content is forbidden."); }, { preconnect() {} });
mock.module("imapflow", () => ({
  ImapFlow: class {
    capabilities = new Set();
    path = "";
    constructor(private options: { host: string; logger: unknown; auth: { user: string } }) {
      log("account", { host: options.host, user: options.auth.user, logger: options.logger });
    }
    on() {}
    async connect() { if (fixture.fail === "connect") throw new Error("synthetic private server diagnostic"); }
    async logout() { log("logout", null); }
    async list() {
      return ["Archive", "Sent", "Sent Items", "Trash", "Junk"].map(path => ({ path, name: path, specialUse: `\\${path}` }));
    }
    async getMailboxLock(path: string, options: unknown) {
      this.path = path;
      log("open", { path, options });
      return { release: () => log("release", path) };
    }
    messages() { return fixture.accounts[this.options.host]?.[this.path] ?? []; }
    async search(query: { header: { "message-id": string } }, options: unknown) {
      log("search", { path: this.path, query, options });
      if (fixture.fail === "search") return false;
      return this.messages().filter((m: { id: string }) => m.id.includes(query.header["message-id"]))
        .map((m: { uid: number }) => m.uid);
    }
    async fetchAll(uids: number[], query: unknown, options: unknown) {
      log("fetch", { path: this.path, uids, query, options });
      return this.messages().filter((m: { uid: number }) => uids.includes(m.uid)).map((m: any) => ({
        uid: m.uid,
        envelope: { messageId: m.id, from: [{ address: m.from ?? "sender@example.test" }], to: [{ address: "sender@example.test" }], date: m.noDate ? undefined : new Date(m.date ?? "2026-12-15T09:00:00Z") },
        bodyStructure: m.structure ?? { type: m.html ? "text/html" : "text/plain", part: "1", size: Buffer.byteLength(m.body) },
        headers: Buffer.from(m.headers ?? ""),
      }));
    }
    async download(uid: string, part: string, options: { maxBytes: number; uid: boolean }) {
      log("download", { path: this.path, uid, part, options });
      if (fixture.fail === "body") throw new Error("synthetic private body diagnostic");
      const message = this.messages().find((m: { uid: number }) => m.uid === Number(uid));
      return { content: Readable.from([Buffer.from(message.partBodies?.[part] ?? message.body).subarray(0, options.maxBytes)]) };
    }
    async messageFlagsAdd() { log("write", null); throw new Error("No flags may change."); }
    async messageMove() { log("write", null); throw new Error("No mail may move."); }
  },
}));
