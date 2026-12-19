#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { ImapFlow } from "imapflow";
import { z } from "zod";
import { MailDetailCommandRequestSchema } from "@the-metafactory/cortex/desk-sdk";
import { imapAccount } from "../src/imap-account";
import { resolveImapSource } from "../src/imap-mail";
import { spawnRunner } from "../src/run";

const requestSchema = MailDetailCommandRequestSchema.extend({ action: z.literal("availability") });

async function lookup(client: ImapFlow, mailbox: string, messageId: string) {
  const lock = await client.getMailboxLock(mailbox, { readOnly: true });
  try {
    const uids = await client.search({ header: { "message-id": messageId } }, { uid: true });
    if (!uids || uids.length > 200) return "unverified";
    if (!uids.length) return "missing";
    const rows = await client.fetchAll(uids, { headers: ["message-id"], flags: true }, { uid: true });
    const pending = new Set(uids);
    let found = false;
    for (const row of rows) {
      if (!pending.delete(row.uid) || !row.flags || !row.headers) return "unverified";
      const header = /^message-id:[ \t]*(?:<([^<>\s]+)>|([^<>\s]+))$/i.exec(row.headers.toString("utf8").replace(/\r\n(?=[ \t])/g, "").trim());
      if (!header) return "unverified";
      if ((header[1] ?? header[2]) !== messageId) continue;
      if (found || row.flags.has("\\Deleted")) return "unverified";
      found = true;
    }
    if (pending.size) return "unverified";
    return found ? "available" : "missing";
  } finally {
    lock.release();
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      account: { type: "string", multiple: true },
      config: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      user: { type: "string" },
      "password-env": { type: "string" },
      starttls: { type: "boolean" },
      mailbox: { type: "string", default: "INBOX" },
    },
  });
  const { account, messageId } = requestSchema.parse(JSON.parse(await Bun.stdin.text()));
  const allowed = values.account ?? [];
  const direct = values.host !== undefined || values.user !== undefined;
  if (direct && (values.config !== undefined || allowed.length !== 1)) throw new Error("Invalid direct IMAP options");
  if (!allowed.includes(account)) return { account, messageId, status: "revoked" };

  try {
    const source = direct
      ? await resolveImapSource({ ...values, account })
      : await imapAccount(account, spawnRunner, values.config);
    const client = new ImapFlow({
      host: source.host, port: source.port, secure: source.secure,
      ...(source.secure ? {} : { doSTARTTLS: true }),
      auth: { user: source.user, pass: source.pass }, logger: false,
    });
    client.on("error", () => client.close());
    try {
      await client.connect();
      return { account, messageId, status: await lookup(client, values.mailbox, messageId) };
    } finally {
      await client.logout().catch(() => client.close());
    }
  } catch {
    return { account, messageId, status: "unverified" };
  }
}

try {
  process.stdout.write(JSON.stringify(await main()));
} catch {
  process.stderr.write("desk-mail-availability: invalid request or command options\n");
  process.exitCode = 1;
}
