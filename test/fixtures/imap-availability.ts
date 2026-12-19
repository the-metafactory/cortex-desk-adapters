import { mock } from "bun:test";
import assert from "node:assert/strict";

mock.module("imapflow", () => ({
  ImapFlow: class {
    id = "";
    constructor(private readonly options: { host: string; auth: { user: string } }) {}
    on() {}
    async connect() {
      assert.equal(this.options.host, "fixture.example.test");
      assert.equal(this.options.auth.user, "fixture@example.test");
    }
    async getMailboxLock(path: string, options: unknown) {
      assert.equal(path, "Inbox-A");
      assert.deepEqual(options, { readOnly: true });
      return { release() {} };
    }
    async search(query: { header: Record<string,string> }, options: unknown) {
      assert.deepEqual(options, { uid: true });
      this.id = query.header["message-id"]!;
      if (this.id === "failed@example.test") return false;
      if (this.id === "missing@example.test") return [];
      return [8, 11];
    }
    async fetchAll(uids: number[], query: unknown, options: unknown) {
      assert.deepEqual(uids, [8, 11]);
      assert.deepEqual(query, { headers: ["message-id"], flags: true });
      assert.deepEqual(options, { uid: true });
      const row = (uid: number, id: string) => ({
        uid, headers: Buffer.from(`Message-ID:${id === "folded@example.test" ? "\r\n" : ""} <${id}>\r\n\r\n`),
        flags: new Set(this.id === "deleted@example.test" ? ["\\Deleted"] : []),
      });
      const first = row(8, this.id === "duplicate@example.test" ? this.id : "prefix-" + this.id);
      if (this.id === "race@example.test") return [first];
      return [first, row(11, this.id === "substring@example.test" ? "other-" + this.id : this.id)];
    }
    async logout() {}
    close() {}
  },
}));
