import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MailDetailCommandResultSchema } from "@the-metafactory/cortex/desk-sdk";

const account = "fixture";
const direct = ["--host", "fixture.example.test", "--user", "fixture@example.test"];
async function detail(localId: string, args = direct, requestedAccount = account) {
  const messageId = `${localId}@example.test`;
  const process = Bun.spawn([
    "bun", "--preload", "./test/fixtures/imap-detail.ts", "./bin/desk-mail-detail.ts", "--account", account, ...args,
  ], {
    env: { ...Bun.env, DESK_IMAP_PASSWORD: "fixture-only" },
    stdin: new Blob([JSON.stringify({ action: "detail", account: requestedAccount, messageId })]),
    stdout: "pipe", stderr: "pipe",
  });
  const [output, stderr, code] = await Promise.all([
    new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited,
  ]);
  expect(stderr).toBe(localId === "failed" ? "desk-mail-detail: read failed\n" : "");
  expect(code).toBe(0);
  return MailDetailCommandResultSchema.parse(output);
}

test("real command reads the exact ID and preserves paragraphs, plain quotes, and explicit parent order", async () => {
  expect(await detail("reply")).toMatchObject({
    status: "found", account, messageId: "reply@example.test", place: "inbox",
    from: "correspondent@example.test",
    text: "Thank you.\n\nThe second section needs a measured estimate.",
    quoted: "On Monday, Sam wrote:\n> Is the estimate ready?",
    references: ["missing@example.test", "sent@example.test"], truncated: false,
  });
  expect(await detail("uncertain")).toMatchObject({ text: "First\n\n> Quoted line\n\nInline response." });
});

test("account config reads old Sent mail with true correspondence and rejects ungranted accounts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mail-detail-"));
  const config = join(dir, "mail.json");
  try {
    await writeFile(config, JSON.stringify({
      accounts: Object.fromEntries(["fixture", "other"].map(name => [name, { imap: {
        enabled: true, host: "fixture.example.test", port: 993, tls: true, auth: { user: "fixture@example.test", pass: "fixture-only" },
      } }])),
    }));
    expect(await detail("sent", ["--config", config])).toMatchObject({
      status: "found", place: "sent", from: "principal@example.test", to: ["correspondent@example.test"],
      receivedAt: "2025-02-10T09:00:00.000Z", text: "Old Sent note.",
    });
    expect(await detail("sent", ["--config", config], "other")).toEqual({
      status: "unknown", account: "other", messageId: "sent@example.test",
    });
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("scoped missing, ambiguous, and failed searches expose no mail fields", async () => {
  for (const [id, status] of [["missing", "missing"], ["malformed", "missing"], ["ambiguous", "unknown"], ["failed", "failed"], ["unsupported", "failed"], ["empty", "failed"]] as const) {
    expect(await detail(id)).toEqual({ account, messageId: `${id}@example.test`, status });
  }
});

test("HTML yields inert visible paragraphs and large text is truncated", async () => {
  expect(await detail("html")).toMatchObject({ status: "found", place: "archive", text: "First & safe.\n\nSecond.", truncated: false });
  const result = await detail("large");
  expect(result.status).toBe("found");
  if (result.status !== "found") throw new Error("Fixture unavailable");
  expect(result.text.length).toBe(262_144);
  expect(result.truncated).toBeTrue();
});


test("multipart detail keeps later inline parts and chooses one readable alternative", async () => {
  expect(await detail("mixed")).toMatchObject({ status: "found", text: "First part.\n\nLater part.", truncated: false });
  expect(await detail("alternative")).toMatchObject({ status: "found", text: "HTML fallback.", truncated: false });
  expect(await detail("preferred")).toMatchObject({ status: "found", text: "Plain preferred.", truncated: false });
});
