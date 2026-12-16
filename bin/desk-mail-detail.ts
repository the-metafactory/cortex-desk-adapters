#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { ImapFlow } from "imapflow";
import { MailDetailCommandRequestSchema } from "@the-metafactory/cortex/desk-sdk";
import { imapReadBox } from "../src/imap";
import { imapAccount } from "../src/imap-account";
import { resolveImapSource } from "../src/imap-mail";
import { readMailDetail } from "../src/mail-detail";
import { spawnRunner } from "../src/run";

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
  const request = MailDetailCommandRequestSchema.parse(JSON.parse(await Bun.stdin.text()));
  const identity = { account: request.account, messageId: request.messageId };
  const allowed = values.account ?? [];
  const direct = values.host !== undefined || values.user !== undefined;
  if (direct && (values.config !== undefined || allowed.length !== 1)) throw new Error("Invalid direct IMAP options");
  if (!allowed.includes(request.account)) return { ...identity, status: "unknown" };

  let stage = "configuration";
  try {
    const source = direct
      ? await resolveImapSource({ ...values, account: allowed[0] })
      : await imapAccount(request.account, spawnRunner, values.config);
    stage = "connection";
    const client = new ImapFlow({
      host: source.host, port: source.port, secure: source.secure,
      ...(source.secure ? {} : { doSTARTTLS: true }),
      auth: { user: source.user, pass: source.pass }, logger: false,
    });
    client.on("error", () => undefined);
    try {
      await client.connect();
      stage = "read";
      const box = {
        ...imapReadBox(client),
        findUids: async (messageId: string) => {
          const uids = await client.search({ header: { "message-id": messageId } }, { uid: true });
          if (uids === false) throw new Error("Message-ID search failed");
          return uids;
        },
        messageIdOf: async (uid: number) => {
          const [message] = await client.fetchAll([uid], { envelope: true }, { uid: true });
          return message?.envelope?.messageId;
        },
      };
      return await readMailDetail(request, box, values.mailbox);
    } finally {
      await client.logout().catch(() => client.close());
    }
  } catch {
    process.stderr.write(`desk-mail-detail: ${stage} failed\n`);
    return { ...identity, status: "failed" };
  }
}

try {
  process.stdout.write(JSON.stringify(await main()));
} catch {
  process.stderr.write("desk-mail-detail: invalid request or command options\n");
  process.exitCode = 1;
}
