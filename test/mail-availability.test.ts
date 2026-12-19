import { expect, test } from "bun:test";

async function check(localId: string, status: string, account = "fixture") {
  const messageId = localId + "@example.test";
  const command = Bun.spawn([
    "bun", "--preload", "./test/fixtures/imap-availability.ts", "./bin/desk-mail-availability.ts",
    "--account", "fixture", "--host", "fixture.example.test", "--user", "fixture@example.test", "--mailbox", "Inbox-A",
  ], {
    env: { ...Bun.env, DESK_IMAP_PASSWORD: "fixture-only" },
    stdin: new Blob([JSON.stringify({ action: "availability", account, messageId })]),
    stdout: "pipe", stderr: "pipe",
  });
  expect(await command.exited).toBe(0);
  expect(await new Response(command.stdout).json()).toEqual({ account, messageId, status });
  expect(await new Response(command.stderr).text()).toBe("");
}

test("only an exact unique ID in the authorized account and mailbox is available", async () => {
  await check("reply", "available");
  await check("folded", "available");
  await check("reply", "revoked", "other");
  await check("substring", "missing");
  await check("missing", "missing");
});

test("ambiguous, deleted, incomplete and failed lookups cannot authorize access", async () => {
  for (const id of ["duplicate", "deleted", "race", "failed"]) await check(id, "unverified");
});
