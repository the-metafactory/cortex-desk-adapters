import { expect, it } from "bun:test";
import { appleMailUrl, bodyTargets, mailPreview, parseFrom, readMailPreview, toDeskMail, type EmailListEntry } from "../src/mail";
import { htmlText } from "../src/html-text";

const firstParagraph = (output: string, subject?: string) => mailPreview(output, "text", subject).firstParagraph;
const readFirstParagraph = async (...args: Parameters<typeof readMailPreview>) => (await readMailPreview(...args)).firstParagraph;

it("parses a display name and address, lower-casing the address", () => {
  expect(parseFrom("Ada Lovelace <Ada@Example.org>")).toEqual({ name: "Ada Lovelace", address: "ada@example.org" });
  expect(parseFrom('"Finance & Controlling" <fc@example.ch>')).toEqual({ name: "Finance & Controlling", address: "fc@example.ch" });
  expect(parseFrom("bare@example.ch")).toEqual({ address: "bare@example.ch" });
});

it("builds an Apple Mail link from the Message-ID", () => {
  expect(appleMailUrl("<abc.123@mail.example>")).toBe("message://%3Cabc.123%40mail.example%3E");
  expect(appleMailUrl("abc.123@mail.example")).toBe("message://%3Cabc.123%40mail.example%3E");
});

it("takes the first paragraph after the headers, skipping a greeting", () => {
  const out = ["━━━━", "Subject: Agenda", "From: x <x@y>", "━━━━", "", "Hi Ada,", "", "Could you confirm the agenda", "for Monday?", "", "Thanks"].join("\n");
  expect(firstParagraph(out)).toBe("Could you confirm the agenda for Monday?");
});

it("caps a long paragraph at 400 characters", () => {
  const out = `━━\nh\n━━\n\n${"word ".repeat(200)}`;
  expect(firstParagraph(out)?.length).toBe(398);
});

it("maps a listed message to a Desk mail item", () => {
  const item = toDeskMail({ uid: 1, messageId: "<m1@x>", from: "A <a@x.ch>", subject: "", date: "2026-10-30T14:28:39.000Z", flags: [] }, "work", "Body");
  expect(item).toEqual({ kind: "mail", id: "m1@x", from: { name: "A", address: "a@x.ch" }, subject: "(no subject)", receivedAt: "2026-10-30T14:28:39.000Z", unread: true, firstParagraph: "Body", url: "message://%3Cm1%40x%3E", account: "work" });
});

const SEP = "━".repeat(60);
const getOutput = (body: string): string => ["", SEP, "Subject: Invoice", "From: x <x@y>", "UID: 7", "Flags: ", SEP, body, SEP, ""].join("\n");

/** A fake `email` CLI: the plain-text and HTML output of one message, and every call it received. */
function fakeEmail(plain: string, html: string): { run: (args: string[]) => Promise<string>; calls: string[][] } {
  const calls: string[][] = [];
  return { calls, run: async (args) => (calls.push(args), args.includes("--html") ? getOutput(html) : getOutput(plain)) };
}

it("reads a plain-text mail without fetching its HTML", async () => {
  const email = fakeEmail("Hi Ada,\n\nThe invoice is attached.\n\nBest", "<p>unused</p>");
  expect(await readFirstParagraph(email.run, "work", 7)).toBe("The invoice is attached.");
  expect(email.calls).toEqual([["get", "-a", "work", "-u", "7"]]);
});

it("reads an HTML-only mail from its HTML body, never marking it read", async () => {
  const html = `<html><head><title>Invoice</title><style>p { color: red }</style></head><body>
    <div style="display:none">Preheader text</div><p>Guten Tag Herr Fischer,</p>
    <p>Your invoice of&nbsp;CHF&nbsp;120.00 is due on 30 November &amp; can be paid<br>by card.</p><p>Thanks</p></body></html>`;
  const email = fakeEmail("(no body)", html);
  expect(await readFirstParagraph(email.run, "work", 7)).toBe("Your invoice of CHF 120.00 is due on 30 November & can be paid by card.");
  expect(email.calls).toEqual([["get", "-a", "work", "-u", "7"], ["get", "--html", "-a", "work", "-u", "7"]]);
  expect(email.calls.flat()).not.toContain("--mark-read");
});

it("prefers the plain-text part of a multipart mail", async () => {
  const email = fakeEmail("Plain text paragraph.", "<p>HTML paragraph.</p>");
  expect(await readFirstParagraph(email.run, "work", 7)).toBe("Plain text paragraph.");
  expect(email.calls).toHaveLength(1);
});

it("gives no paragraph for an HTML mail with no visible text", async () => {
  const html = `<html><head><style>.x{}</style></head><body><script>var a = "text";</script><!-- comment -->
    <img src="https://x.example/p.png" alt="logo"><span hidden>secret</span><table><tr><td>&nbsp;</td></tr></table></body></html>`;
  expect(await readFirstParagraph(fakeEmail("(no body)", html).run, "work", 7)).toBeUndefined();
});

it("never passes the CLI's placeholder on as a paragraph", async () => {
  expect(firstParagraph(getOutput("(no body)"))).toBeUndefined();
  expect(mailPreview(getOutput("(no body)"), "html").firstParagraph).toBeUndefined();
  expect(await readFirstParagraph(fakeEmail("(no body)", "(no body)").run, "work", 7)).toBeUndefined();
  const listed = { uid: 1, messageId: "<m1@x>", from: "a@x.ch", subject: "s", date: "2026-10-30T14:28:39.000Z", flags: [] };
  expect(toDeskMail(listed, "work", "(no body)")).not.toHaveProperty("firstParagraph");
});

it("caps an HTML paragraph at 400 characters", async () => {
  const paragraph = await readFirstParagraph(fakeEmail("(no body)", `<p>${"word ".repeat(200)}</p>`).run, "work", 7);
  expect(paragraph?.length).toBe(398);
});

it("turns HTML into the text a reader sees", () => {
  expect(htmlText("<div>One<div>Two</div></div><p>Three<br>four</p>").split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean)).toEqual(["One", "Two", "Three\nfour"]);
  expect(htmlText('<div style="mso-hide:all"><div>nested</div>gone</div>shown')).toBe("shown");
  expect(htmlText('<span style="opacity: 0.5">half</span><span style="opacity:0">none</span>')).toBe("half");
  expect(htmlText("<head><title>t</title><body>no closing head")).toBe("no closing head");
  expect(htmlText("&#x41;&#66;&lt;&unknown; a < b")).toBe("AB<&unknown; a < b");
  expect(htmlText("<script>never closed")).toBe("");
});

it("does not read the word hidden inside an attribute value as the hidden attribute", () => {
  expect(htmlText('<a title="no hidden fees" class="x hidden y">Pay now</a>')).toBe("Pay now");
});

it("scans hostile HTML in linear time", () => {
  const hostile = [
    "<div>".repeat(200_000),
    '<p style="display:none">'.repeat(100_000),
    `<span hidden>${"<span>".repeat(100_000)}`,
    "<style>x</style>".repeat(100_000),
    "<!--x-->".repeat(100_000),
    "&#x41;&amp;".repeat(100_000),
    "<div ".repeat(100_000),
  ];
  for (const html of hostile) {
    const started = performance.now();
    htmlText(html);
    expect(performance.now() - started).toBeLessThan(1000);
  }
});

const listEntry = (uid: number, seen: boolean): EmailListEntry => ({ uid, messageId: `<${uid}@x>`, from: "a@x", subject: "s", date: "2026-11-14T10:00:00Z", flags: seen ? ["\\Seen"] : [] });

it("reads the body of a read mail still in the inbox", () => {
  const listed = [listEntry(3, true), listEntry(2, false), listEntry(1, true)];
  expect(bodyTargets(listed, 15).map((m) => m.uid)).toEqual([3, 2, 1]);
});

it("reads the newest count, plus older unread mail up to count", () => {
  const listed = [listEntry(4, true), listEntry(3, true), listEntry(2, false), listEntry(1, true)];
  expect(bodyTargets(listed, 2).map((m) => m.uid)).toEqual([4, 3, 2]);
});

it("skips an HTML heading that only repeats the subject", async () => {
  const subject = "InVisible GmbH – Ihre Rechnung für automatische Verlängerungen";
  const html = `<html><body><h1>InVisible GmbH –  Ihre Rechnung für automatische Verlängerungen</h1>
    <p>Vielen Dank für Ihre Bestellung. Im Anhang finden Sie Ihre Rechnung.</p></body></html>`;
  expect(await readFirstParagraph(fakeEmail("(no body)", html).run, "personal", 7, subject)).toBe("Vielen Dank für Ihre Bestellung. Im Anhang finden Sie Ihre Rechnung.");
});

it("skips a plain-text first line that repeats the subject, and keeps it without a subject", () => {
  const out = getOutput("Invoice\n\nYour invoice for November is attached.");
  expect(firstParagraph(out, "Invoice")).toBe("Your invoice for November is attached.");
  expect(firstParagraph(out)).toBe("Invoice");
});

it("keeps a paragraph that only starts with the subject", () => {
  expect(firstParagraph(getOutput("Invoice 42 is overdue since Monday."), "Invoice")).toBe("Invoice 42 is overdue since Monday.");
});

it("reads older replies to sent mail within a bounded extra batch", () => {
  const listed = [4, 3, 2, 1].map(uid => listEntry(uid, true));
  const replies = new Set(["2@x", "1@x"]);
  expect(bodyTargets(listed, 1, replies).map(m => m.uid)).toEqual([4, 2]);
  expect(bodyTargets(listed, 0, replies)).toEqual([]);
});

it("only identifies a preview as the full reply when no further authored text follows", async () => {
  const read = (text: string, html = "") => readMailPreview(fakeEmail(text, html).run, "work", 7);
  expect(await read("Done.\n\nExcept the figures.")).toEqual({ firstParagraph: "Done.", firstParagraphIsReply: false });
  expect((await read("Done.\n\n> Please check.\n\nExcept the figures.")).firstParagraphIsReply).toBe(false);
  expect((await read("Done.\n\n--\nAda\n> Please check.\nExcept the figures.")).firstParagraphIsReply).toBe(false);
  expect((await read("Done.\n\nOn Mon, Ada wrote:\n> Please check.")).firstParagraphIsReply).toBe(true);
  expect((await read("Done.\n\nOn Mon, Ada wrote:")).firstParagraphIsReply).toBe(false);
  expect(await read("Done!\n\n> Please check.")).toEqual({ firstParagraph: "Done!", firstParagraphIsReply: true });
  expect(await read("(no body)", "<p>Done.</p><p>Except the figures.</p>")).toEqual({ firstParagraph: "Done.", firstParagraphIsReply: false });
  expect(await read("(no body)", "<p>done</p><p>--</p><p>Ada</p>")).toEqual({ firstParagraph: "done", firstParagraphIsReply: true });
  expect((await read("(no body)", "<blockquote>Done</blockquote>")).firstParagraphIsReply).toBe(false);
});
