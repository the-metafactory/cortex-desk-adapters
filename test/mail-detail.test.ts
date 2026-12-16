import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MailDetailCommandRequestSchema, MailDetailCommandResultSchema } from "@the-metafactory/cortex/desk-sdk";
import { DETAIL_BYTES, detailOf, detailText, readDetailRequest } from "../src/mail-detail";
import type { DetailBox } from "../src/mail-detail";

const ID = "reply@example.test";
const PARENT = "parent@example.test";
const BODY = "Thank you.\n\nThe second section needs a measured estimate.\n\nThird paragraph: please revise it.\n\nOn Monday Ada wrote:\n> What do you think?";
const request = (messageId = ID, account = "work") => MailDetailCommandRequestSchema.parse({ action: "detail", account, messageId });

describe("complete reply text", () => {
  it("preserves every current paragraph and separates only a definite trailing quote", () => {
    expect(detailText(BODY)).toEqual({
      text: "Thank you.\n\nThe second section needs a measured estimate.\n\nThird paragraph: please revise it.",
      quoted: "On Monday Ada wrote:\n> What do you think?",
    });
  });
  it("retains interleaved answers, uncertain attributions, forwarded headers and signatures", () => {
    for (const text of ["A reply.\n\n> Question\nMy inline answer.", "A reply.\n\nOn Monday Ada wrote:\nUncertain quote.", "From: Ada\n\nCurrent text.\n-- \nSignature"]) {
      expect(detailText(text)).toEqual({ text });
    }
  });
  it("normalizes line endings and strips control characters without flattening paragraphs", () => {
    expect(detailText("One.\r\n\r\nTwo.\0\x1b")).toEqual({ text: "One.\n\nTwo." });
  });
  it("accepts only the released strict request shape before any connection", () => {
    expect(readDetailRequest(JSON.stringify(request()))).toEqual(request());
    for (const value of ["{", "null", JSON.stringify({ ...request(), extra: true }), JSON.stringify(request()).replace(ID, `<${ID}>`), JSON.stringify({ ...request(), action: "history" }), JSON.stringify({ ...request(), account: "work\nother" })]) {
      expect(() => readDetailRequest(value)).toThrow();
    }
  });
});

interface Message {
  uid: number;
  id: string;
  body: string;
  headers?: string;
  html?: boolean;
  from?: string;
  date?: string;
  noDate?: boolean;
  structure?: unknown;
  partBodies?: Record<string, string>;
}
type Mailboxes = Record<string, Message[]>;
const mail = (overrides: Partial<Message> = {}): Message => ({ uid: 7, id: `<${ID}>`, body: BODY, ...overrides });
let dir: string;
afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

async function setup(boxes: Mailboxes, extras: Record<string, unknown> = {}) {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = await mkdtemp(join(tmpdir(), "desk-detail-"));
  await mkdir(join(dir, ".config", "email"), { recursive: true });
  const account = (host: string) => ({ imap: { enabled: true, host, port: 993, tls: true, auth: { user: "fixture@example.test", pass: "synthetic-secret" } } });
  await writeFile(join(dir, ".config", "email", "config.json"), JSON.stringify({ accounts: { work: account("personal.example.test") } }));
  await writeFile(join(dir, "portable.json"), JSON.stringify({ accounts: { work: account("portable.example.test"), other: account("other.example.test") } }));
  await writeFile(join(dir, "fixture.json"), JSON.stringify({ accounts: { "personal.example.test": boxes, "portable.example.test": boxes, "other.example.test": { INBOX: [mail({ body: "Other account secret." })] } }, ...extras }));
}

async function command(input: unknown = request(), args: string[] = []) {
  const child = Bun.spawn([process.execPath, "--preload", join(import.meta.dir, "fixtures/mail-detail-imap.ts"), join(import.meta.dir, "../bin/desk-mail-detail.ts"), "--account", "work", ...args], {
    env: { HOME: dir, PATH: "/usr/bin:/bin", DETAIL_FIXTURE: join(dir, "fixture.json"), DETAIL_LOG: join(dir, "events.jsonl") },
    stdin: new TextEncoder().encode(JSON.stringify(input)), stdout: "pipe", stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr, result: stdout ? MailDetailCommandResultSchema.parse(stdout) : undefined };
}
async function events(): Promise<{ event: string; value: any }[]> {
  return (await readFile(join(dir, "events.jsonl"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

describe("released mail detail command with synthetic IMAP", () => {
  for (const portable of [false, true]) {
    it(`reads the full current reply and referenced older Sent through ${portable ? "--config" : "the personal email config"}`, async () => {
      await setup({ INBOX: [mail({ headers: `References: <older@example.test>\r\n <${PARENT}>\r\nIn-Reply-To: <${PARENT}>\r\n` })], "Sent Items": [mail({ uid: 10, id: `<${PARENT}>`, from: "fixture@example.test", date: "2025-02-10T09:00:00Z", body: "An earlier question.\n\nPlease measure the cost." })] });
      const args = portable ? ["--config", join(dir, "portable.json")] : [];
      const current = await command(request(), args);
      expect(current).toMatchObject({ code: 0, stderr: "", result: { account: "work", messageId: ID, status: "found", place: "inbox", truncated: false, references: ["older@example.test", PARENT], ...detailText(BODY) } });
      // This is Cortex's traversal: ask for the direct reference, never a subject/date search.
      const prior = await command(request(PARENT), args);
      expect(prior.result).toMatchObject({ status: "found", place: "sent", from: "fixture@example.test", to: ["sender@example.test"], receivedAt: "2025-02-10T09:00:00.000Z", text: "An earlier question.\n\nPlease measure the cost." });
      const log = await events();
      expect(log.filter(e => e.event === "account").map(e => e.value)).toEqual(Array(2).fill({ host: portable ? "portable.example.test" : "personal.example.test", user: "fixture@example.test", logger: false }));
      expect(log.filter(e => e.event === "open").every(e => e.value.options.readOnly === true)).toBe(true);
      expect(log.filter(e => e.event === "search").every(e => Object.keys(e.value.query).join() === "header" && e.value.options.uid === true)).toBe(true);
      expect(log.filter(e => e.event === "download").every(e => e.value.options.uid && e.value.options.maxBytes === DETAIL_BYTES + 1)).toBe(true);
      expect(log.filter(e => e.event === "download")).toHaveLength(2);
      expect(log.filter(e => e.event === "write" || e.event === "remote")).toEqual([]);
      expect(JSON.stringify(log)).not.toContain("measured estimate");
      expect(JSON.stringify(log)).not.toContain("synthetic-secret");
    });
  }

  it("rejects substring matches and preserves account boundaries", async () => {
    await setup({ INBOX: [mail({ id: `<prefix-${ID}>` })] });
    const out = await command(request(), ["--config", join(dir, "portable.json")]);
    expect(out.result).toEqual({ account: "work", messageId: ID, status: "missing" });
    expect(out.stdout).not.toContain("Other account secret");
    expect((await events()).filter(e => e.event === "download")).toEqual([]);
    expect((await command(request(ID, "absent"), ["--config", join(dir, "portable.json")])).result).toMatchObject({ status: "unknown", account: "absent" });
    expect((await events()).filter(e => e.event === "account")).toHaveLength(1);
  });

  const ambiguous: Mailboxes[] = [{ INBOX: [mail(), mail({ uid: 8 })] }, { INBOX: [mail()], Archive: [mail()] }];
  for (const boxes of ambiguous) {
    it("returns unknown for ambiguous exact matches without downloading either body", async () => {
      await setup(boxes);
      expect((await command()).result).toEqual({ account: "work", messageId: ID, status: "unknown" });
      expect((await events()).filter(e => e.event === "download")).toEqual([]);
    });
  }

  it("reads Archive and a custom Inbox but never Junk, Trash or arbitrary folders", async () => {
    await setup({ Archive: [mail()] });
    expect((await command()).result).toMatchObject({ status: "found", place: "archive" });
    await setup({ CustomInbox: [mail()] });
    expect((await command(request(), ["--mailbox", "CustomInbox"])).result).toMatchObject({ status: "found", place: "inbox" });
    await setup({ Junk: [mail()], Trash: [mail()], Elsewhere: [mail()] });
    expect((await command()).result).toMatchObject({ status: "missing" });
    expect((await events()).filter(e => e.event === "open").some(e => ["Junk", "Trash", "Elsewhere"].includes(e.value.path))).toBe(false);
  });

  it("renders HTML as visible text without scripts, hidden content or fetching remote images", async () => {
    await setup({ INBOX: [mail({ html: true, body: '<head><title>hidden</title></head><p>Thank you.</p><p>The second &amp; third paragraphs matter.</p><p>Third.</p><script>private script</script><div hidden>private hidden text</div><style>private style</style><img src="https://remote.example.test/pixel"><blockquote><p>Uncertain old text.</p></blockquote>' })] });
    const out = await command();
    expect(out.result).toMatchObject({ status: "found", text: expect.stringContaining("The second & third paragraphs matter."), truncated: false });
    expect(out.result).not.toHaveProperty("quoted");
    expect(out.stdout).toContain("Uncertain old text.");
    expect(out.stdout).not.toContain("private");
    expect(out.stdout).not.toContain("https://");
    expect((await events()).filter(e => e.event === "remote")).toEqual([]);
  });

  it("does not choose text attachments over the body", async () => {
    await setup({ INBOX: [mail({ body: "<p>Visible body.</p><p>Later paragraph.</p>", structure: { type: "multipart/mixed", childNodes: [{ type: "text/plain", part: "1", disposition: "attachment" }, { type: "text/html", part: "2" }] } })] });
    expect((await command()).result).toMatchObject({ text: "Visible body.\n\nLater paragraph." });
    expect((await events()).find(e => e.event === "download")?.value.part).toBe("2");
  });

  it("does not substitute an embedded forwarded message for the current HTML reply", async () => {
    await setup({ INBOX: [mail({
      body: "unused", partBodies: { "1.1": "An old embedded message.", "2": "<p>The current reply.</p><p>Later feedback matters.</p>" },
      structure: { type: "multipart/mixed", childNodes: [
        { type: "message/rfc822", childNodes: [{ type: "text/plain", part: "1.1" }] },
        { type: "text/html", part: "2" },
      ] },
    })] });
    expect((await command()).result).toMatchObject({ text: "The current reply.\n\nLater feedback matters." });
    expect((await events()).find(e => e.event === "download")?.value.part).toBe("2");
  });

  for (const portable of [false, true]) {
    it(`preserves inline text around an image and the final quote with ${portable ? "portable" : "personal"} config`, async () => {
      await setup({ INBOX: [mail({
        body: "unused", partBodies: {
          "1": "First paragraph.\n\n> An inline question",
          "3": "Second paragraph answers it.\n\nThird paragraph.\n\n> Old trailing text",
        },
        structure: { type: "multipart/mixed", childNodes: [
          { type: "text/plain", part: "1" }, { type: "image/png", part: "2" }, { type: "text/plain", part: "3" },
        ] },
      })] });
      expect((await command(request(), portable ? ["--config", join(dir, "portable.json")] : [])).result).toMatchObject({
        status: "found", truncated: false,
        text: "First paragraph.\n\n> An inline question\n\nSecond paragraph answers it.\n\nThird paragraph.",
        quoted: "> Old trailing text",
      });
      expect((await events()).filter(e => e.event === "download").map(e => e.value.part)).toEqual(["1", "3"]);
    });
  }

  for (const portable of [false, true]) {
    it(`skips empty rendered inline parts with ${portable ? "portable" : "personal"} config`, async () => {
      await setup({ INBOX: [mail({
        body: "unused", partBodies: {
          "1": "First paragraph.", "3": " \t\n", "5": "<p> </p><script>hidden</script>",
          "7": "Second paragraph.", "8": "",
        },
        structure: { type: "multipart/mixed", childNodes: [
          { type: "text/plain", part: "1" }, { type: "image/png", part: "2" },
          { type: "text/plain", part: "3" }, { type: "image/png", part: "4" },
          { type: "text/html", part: "5" }, { type: "image/png", part: "6" },
          { type: "text/plain", part: "7" }, { type: "text/plain", part: "8" },
        ] },
      })] });
      expect(await command(request(), portable ? ["--config", join(dir, "portable.json")] : [])).toMatchObject({
        code: 0, stderr: "", result: { status: "found", truncated: false, text: "First paragraph.\n\nSecond paragraph." },
      });
    });

    for (const count of [50, 51, 1000]) {
      it(`bounds downloads for ${count} mostly empty parts with ${portable ? "portable" : "personal"} config`, async () => {
        const partBodies = Object.fromEntries(Array.from({ length: count }, (_, index) => [String(index + 1),
          index === 0 ? "Opening." : index === 49 ? "Last allowed paragraph." : index === 50 ? "Beyond the limit." : "",
        ]));
        await setup({ INBOX: [mail({
          body: "unused", partBodies,
          structure: { type: "multipart/mixed", childNodes: Object.keys(partBodies).map(part => ({ type: "text/plain", part })) },
        })] });
        expect(await command(request(), portable ? ["--config", join(dir, "portable.json")] : [])).toMatchObject({
          code: 0, stderr: "", result: { status: "found", truncated: count > 50, text: "Opening.\n\nLast allowed paragraph." },
        });
        const log = await events();
        expect(log.filter(e => e.event === "download")).toHaveLength(50);
        expect(log.filter(e => e.event === "write" || e.event === "remote")).toEqual([]);
      });
    }
  }

  it("charges empty part bytes without charging an unused paragraph separator", async () => {
    const last = "a".repeat(DETAIL_BYTES - 8 - 3 - 2);
    await setup({ INBOX: [mail({
      body: "unused", partBodies: { "1": "Opening.", "2": " \t\n", "3": last },
      structure: { type: "multipart/mixed", childNodes: [
        { type: "text/plain", part: "1" }, { type: "text/plain", part: "2" }, { type: "text/plain", part: "3" },
      ] },
    })] });
    expect((await command()).result).toMatchObject({ status: "found", truncated: false, text: "Opening.\n\n" + last });
    expect((await events()).filter(e => e.event === "download")[2]!.value.options.maxBytes).toBe(last.length + 1);
  });

  it("keeps an HTML body and its separate plain-text footer", async () => {
    await setup({ INBOX: [mail({
      body: "unused", partBodies: {
        "1": '<p>First paragraph.</p><p>Second paragraph.</p><script>private script</script><img src="https://remote.example.test/pixel">',
        "2": "List footer.",
      },
      structure: { type: "multipart/mixed", childNodes: [
        { type: "text/html", part: "1" }, { type: "text/plain", part: "2" },
      ] },
    })] });
    expect((await command()).result).toMatchObject({
      status: "found", truncated: false, text: "First paragraph.\n\nSecond paragraph.\n\nList footer.",
    });
    expect((await events()).filter(e => e.event === "remote" || e.event === "write")).toEqual([]);
  });

  it("chooses alternatives locally while retaining surrounding mixed and related text", async () => {
    await setup({ INBOX: [mail({
      body: "unused", partBodies: {
        "1": "<p>Opening HTML.</p>", "2.1": "Plain alternative.", "2.2.1": "<p>Duplicate HTML.</p>",
        "3.1.1": "<p>HTML-only alternative.</p>", "4": "Footer.",
      },
      structure: { type: "multipart/mixed", childNodes: [
        { type: "text/html", part: "1" },
        { type: "multipart/alternative", childNodes: [
          { type: "text/plain", part: "2.1" },
          { type: "multipart/related", childNodes: [{ type: "text/html", part: "2.2.1" }, { type: "image/png", part: "2.2.2" }] },
        ] },
        { type: "multipart/alternative", childNodes: [
          { type: "multipart/related", childNodes: [{ type: "text/html", part: "3.1.1" }, { type: "image/png", part: "3.1.2" }] },
          { type: "text/plain", part: "3.2", disposition: "attachment" },
        ] },
        { type: "text/plain", part: "4" },
      ] },
    })] });
    expect((await command()).result).toMatchObject({
      status: "found", truncated: false,
      text: "Opening HTML.\n\nPlain alternative.\n\nHTML-only alternative.\n\nFooter.",
    });
    expect((await events()).filter(e => e.event === "download").map(e => e.value.part)).toEqual(["1", "2.1", "3.1.1", "4"]);
  });

  for (const remaining of [0, 2, 8]) {
    it(`flags a later inline text part clipped or skipped with ${remaining} bytes left`, async () => {
      const first = "a".repeat(DETAIL_BYTES - remaining);
      await setup({ INBOX: [mail({
        body: "unused", partBodies: { "1": first, "2": "Later feedback." },
        structure: { type: "multipart/mixed", childNodes: [
          { type: "text/plain", part: "1" }, { type: "text/plain", part: "2" },
        ] },
      })] });
      const result = (await command()).result;
      expect(result).toMatchObject({ status: "found", truncated: true });
      if (result?.status === "found") {
        expect(result.text).toBe(remaining > 2 ? (first + "\n\nLater feedback.".slice(0, remaining)).trimEnd() : first);
        expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(DETAIL_BYTES);
      }
      const downloads = (await events()).filter(e => e.event === "download");
      expect(downloads).toHaveLength(remaining > 2 ? 2 : 1);
      if (remaining > 2) expect(downloads[1]!.value.options.maxBytes).toBe(remaining - 2 + 1);
    });
  }

  it("does not flag complete multipart text exactly at the shared cap", async () => {
    const first = "a".repeat(DETAIL_BYTES - 8);
    await setup({ INBOX: [mail({
      body: "unused", partBodies: { "1": first, "2": "Footer" },
      structure: { type: "multipart/mixed", childNodes: [
        { type: "text/plain", part: "1" }, { type: "text/plain", part: "2" },
      ] },
    })] });
    expect((await command()).result).toMatchObject({ status: "found", truncated: false, text: first + "\n\nFooter" });
  });

  it("clips a later UTF-8 part without exceeding the shared byte cap", async () => {
    const first = "a".repeat(DETAIL_BYTES - 5);
    await setup({ INBOX: [mail({
      body: "unused", partBodies: { "1": first, "2": "ééé" },
      structure: { type: "multipart/mixed", childNodes: [
        { type: "text/plain", part: "1" }, { type: "text/plain", part: "2" },
      ] },
    })] });
    const result = (await command()).result;
    expect(result).toMatchObject({ status: "found", truncated: true, text: first + "\n\né" });
    if (result?.status === "found") expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(DETAIL_BYTES);
  });

  it("flags encoded part size against the remaining shared budget", async () => {
    const first = "a".repeat(DETAIL_BYTES - 10);
    await setup({ INBOX: [mail({
      body: "unused", partBodies: { "1": first, "2": "Footer" },
      structure: { type: "multipart/mixed", childNodes: [
        { type: "text/plain", part: "1" }, { type: "text/plain", part: "2", size: 9 },
      ] },
    })] });
    expect((await command()).result).toMatchObject({ status: "found", truncated: true, text: first + "\n\nFooter" });
  });

  for (const html of [false, true]) {
    it(`flags a bounded ${html ? "HTML" : "plain text"} read explicitly`, async () => {
      await setup({ INBOX: [mail({ html, body: (html ? "<p>" : "") + "é".repeat(DETAIL_BYTES) })] });
      const out = await command();
      expect(out.result).toMatchObject({ status: "found", truncated: true });
      if (out.result?.status === "found") expect(out.result.text.length).toBeLessThanOrEqual(262144);
      expect((await events()).filter(e => e.event === "download")).toHaveLength(1);
    });
  }

  for (const fail of ["connect", "search", "body"]) {
    it(`distinguishes failed ${fail} from missing mail without leaking diagnostics`, async () => {
      await setup({ INBOX: [mail()] }, { fail });
      const out = await command();
      expect(out).toMatchObject({ code: 0, stderr: `desk-mail-detail: ${fail === "connect" ? "connection" : "read"} failed\n`, result: { status: "failed", account: "work", messageId: ID } });
      expect(out.stdout).not.toContain("private");
    });
  }

  it("returns unknown for unreadable identity and bounds header candidates", async () => {
    for (const message of [mail({ noDate: true })]) {
      await setup({ INBOX: [message] });
      expect((await command()).result).toMatchObject({ status: "unknown" });
      expect((await events()).filter(e => e.event === "download")).toEqual([]);
    }
    await setup({ INBOX: Array.from({ length: 101 }, (_, uid) => mail({ uid, id: `<prefix${uid}-${ID}>` })) });
    expect((await command()).result).toMatchObject({ status: "unknown" });
    expect((await events()).filter(e => e.event === "fetch")).toEqual([]);
  });

  it("bounds references to the closest 100 and retains exact parent IDs", async () => {
    const ids = Array.from({ length: 110 }, (_, index) => `ref${index}@example.test`);
    await setup({ INBOX: [mail({ headers: `References: <${PARENT}> ${ids.map(id => `<${id}>`).join(" ")}\r\nIn-Reply-To: <${PARENT}>` })] });
    expect((await command()).result).toMatchObject({ references: [...ids.slice(-99), PARENT] });
  });

  it("rejects malformed requests before connecting and prints only a generic error", async () => {
    await setup({ INBOX: [mail()] });
    const out = await command({ ...request(), messageId: `<${ID}>` });
    expect(out).toMatchObject({ code: 1, stdout: "", stderr: "desk-mail-detail: invalid request or command options\n" });
    expect(await events()).toEqual([]);
  });
});

it("treats a message expunged between search and body fetch as missing", async () => {
  const box: DetailBox = {
    folders: async () => [], inFolder: async (_path, work) => work(),
    search: async () => [], findUids: async () => [7], messageIdOf: async () => `<${ID}>`,
    fetch: async () => [], text: async () => { throw new Error("No body should be read."); },
  };
  expect(await detailOf(request(), box)).toEqual({ account: "work", messageId: ID, status: "missing" });
});

it("refuses a changed UID or Message-ID after reopening before downloading a body", async () => {
  for (const message of [{ uid: 8, envelope: { messageId: `<${ID}>` } }, { uid: 7, envelope: { messageId: "<different@example.test>" } }]) {
    let downloaded = false;
    const box: DetailBox = {
      folders: async () => [], inFolder: async (_path, work) => work(),
      search: async () => [], findUids: async () => [7], messageIdOf: async () => `<${ID}>`,
      fetch: async () => [message], text: async () => { downloaded = true; return "Private body."; },
    };
    expect(await detailOf(request(), box)).toEqual({ account: "work", messageId: ID, status: "unknown" });
    expect(downloaded).toBe(false);
  }
});

it("retains named Archiv lookup and treats Inbox case-insensitively", async () => {
  let path = "";
  const opened: string[] = [];
  const box: DetailBox = {
    folders: async () => [{ path: "Archiv", name: "Archiv" }],
    inFolder: async (folder, work) => { path = folder; opened.push(folder); return work(); },
    search: async () => [], findUids: async () => path === "Archiv" ? [7] : [],
    messageIdOf: async () => `<${ID}>`,
    fetch: async () => [{ uid: 7, envelope: { messageId: `<${ID}>`, from: [{ address: "sender@example.test" }], date: new Date("2026-12-15T09:00:00Z") }, bodyStructure: { type: "text/plain" } }],
    text: async () => "Archived reply.",
  };
  expect(await detailOf(request(), box, "inbox")).toMatchObject({ status: "found", place: "archive", text: "Archived reply." });
  expect(opened).toEqual(["Archiv", "INBOX", "Archiv"]);
});

it("withholds a body when reopening reveals a new exact duplicate", async () => {
  let searches = 0;
  let downloaded = false;
  const box: DetailBox = {
    folders: async () => [], inFolder: async (_path, work) => work(), search: async () => [],
    findUids: async () => ++searches === 1 ? [7] : [7, 8],
    messageIdOf: async () => `<${ID}>`, fetch: async () => [],
    text: async () => { downloaded = true; return "Private body."; },
  };
  expect(await detailOf(request(), box)).toEqual({ account: "work", messageId: ID, status: "unknown" });
  expect(downloaded).toBe(false);
});
