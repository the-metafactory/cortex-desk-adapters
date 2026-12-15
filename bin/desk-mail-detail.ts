#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { withDetailBox } from "../src/imap";
import { detailOf, readDetailRequest } from "../src/mail-detail";

try {
  const { values } = parseArgs({ options: { config: { type: "string" }, mailbox: { type: "string" } } });
  const request = readDetailRequest(await Bun.stdin.text());
  const target = { account: request.account, messageId: request.messageId };
  const result = await withDetailBox(request.account, box => detailOf(request, box, values.mailbox), values.config)
    .catch(() => ({ ...target, status: "failed" as const }));
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch {
  process.stderr.write("The mail detail request could not be read.\n");
  process.exitCode = 1;
}
