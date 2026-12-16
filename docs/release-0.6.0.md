# cortex-desk-adapters v0.6.0 release target

Refs #89. This version prepares `desk-mail-detail`, the on-demand reader for complete replies and referenced correspondence. Publishing the tag and updating Threva's archive checksum follow review and merge; this file does not assert that a release exists.

The portable package and executable registry include `desk-mail-detail`. Personal installations use it without `--config`, reading the existing email CLI config; portable installations supply the mail account file that `threva setup` writes. Existing source previews, status-only history commands and flags are unchanged. Calendar grants and existing mail actions are unchanged. The detail reader requires an explicit `--account` grant for each account it may read.

The Cortex dependency is pinned to the commit of [v6.69.0](https://github.com/the-metafactory/cortex/releases/tag/v6.69.0), `e3a0523ce476b3e3b97090172795350462cd88e2`. Both runtime validation and TypeScript declarations come from its `./desk-sdk` export (SDK 1.26.0). The reader consumes `MailDetailCommandRequestSchema` and emits `MailDetailCommandResultSchema`; there is no copied wire contract.

## Threva configuration

After publication, pin **cortex-desk-adapters v0.6.0** and its matching source archive checksum. Run it with Cortex v6.69.0 or later:

```yaml
mc:
  desk:
    mail:
      actions:
        detail: [/absolute/path/to/bun, /absolute/path/to/cortex-desk-adapters/bin/desk-mail-detail.ts, --account, personal, --config, /absolute/path/to/mail.json]
        timeoutSeconds: 12
```

An older Cortex or an installation without `actions.detail` retains previews and history. v0.5.0 adapters do not provide the new reader. The command uses one account-scoped connection and exact Message-ID matching, opens only Inbox, Archive and recognized Sent folders, and returns `unknown` on ambiguous matches rather than choosing a copy. No near-term date filter limits a referenced Sent lookup. Cortex owns authorized-card admission, prior-reference traversal, sender/recipient verification and read deadlines.

Selected inline parts share a 256 KiB decoded UTF-8 byte budget, including paragraph separators, with a one-byte clipping probe per download; at most 50 selected parts are downloaded. Additional selected parts set `truncated`. Empty rendered parts add no separator, while their downloaded bytes still count toward the byte budget. Search validation is capped at 100 candidate UIDs per folder, output references and recipients at 100 each. An encoded part size above the remaining budget conservatively sets `truncated`, even when decoding shrinks the text. Plain text is preferred to HTML within each `multipart/alternative`; other inline text parts are concatenated in MIME order, with attachments and nested messages excluded. Clipped or skipped selected parts always set `truncated`. Only definite trailing `>` quotations are separated after combining the parts; uncertain or HTML quotations remain inline.

## Synthetic integration evidence

Run on the host with:

```sh
bun test test/mail-detail.test.ts test/mail-detail-command.test.ts test/history.test.ts test/move.test.ts test/cortex-contract.test.ts test/check-portable.test.ts
bunx tsc --noEmit
bunx tsc --noEmit -p personal
```

`test/mail-detail.test.ts` launches the actual `bin/desk-mail-detail.ts` subprocess with the isolated `test/fixtures/mail-detail-imap.ts` transport. It validates stdin and stdout with schemas imported from the released SDK. It reads a reply with substantive second and third paragraphs, then makes Cortex's separate referenced-parent request and reads a Sent message dated February 2025. Both the default personal config and explicit portable config succeed with only their configured account host contacted.

The same command probes substring-only IDs, duplicate exact IDs within and across folders, a different account containing the requested ID, an absent account, custom Inbox and Archive, and messages available only in excluded folders. It verifies bounded candidate handling, failed search/connection/body reads, incomplete identities, attachment and forwarded-message exclusion, reference ordering/caps, HTML conversion and clipping. An additional reader fixture covers expunging between search and fetch. Output distinguishes `missing`, `unknown` and `failed` and suppresses private diagnostics.

The synthetic transport records only operations and metadata, never bodies or secrets. Assertions check read-only mailbox locks, UID-scoped operations, bounded downloads of selected inline parts, `logger: false`, no writes or remote fetches, and no private diagnostic output. This is command-to-SDK integration with a simulated transport, not a live account probe. BODY.PEEK is provided by the existing ImapFlow download/fetch implementation; no server credentials or private messages are used. Existing source and history tests cover the unchanged lightweight list behavior.

Host verification for this implementation: the focused mail/source checks passed (96 tests across nine files), and both root and personal typechecks passed. The final `bun test && bunx tsc --noEmit` passed with 537 tests passed, 18 existing macOS binary tests skipped, and zero failures. A direct synthetic CLI probe returned all three current paragraphs with the parent reference, then returned the February 2025 Sent message; both calls exited 0 with empty stderr. Independent review verified the parent-ordering and embedded-message regression corrections.

## Multipart review regression evidence

The synthetic CLI reproduced the review finding before this correction: a mixed reply with text, an inline image, then two more paragraphs returned `"text":"First paragraph.","truncated":false` with exit 0 and empty stderr. `bun test test/mail-detail.test.ts` then failed seven new command assertions (23 passed, 7 failed), including the HTML-body/plain-footer loss and missing clipping flags for later parts.

The corrected command tests preserve text around images, HTML bodies with separate plain footers, and nested alternative/related bodies without duplicate representations. Quotation separation runs after assembly, retaining inline answers across part boundaries. Shared-budget checks cover skipped parts, partially read later parts, exact fit, UTF-8 clipping and conservative encoded-size clipping. All fixtures are synthetic and run through the released SDK schemas and actual command; both personal and portable account configurations are exercised.

After correction, `bun test test/mail-detail.test.ts` passed all 33 tests with zero failures; root and personal typechecks also passed. This supplies the multipart regression evidence for `adapter-reply-detail-verified` (Refs #89). Independent read-only review found no code blockers and identified the single-part documentation that this correction updates.

The second review pass reproduced extra blank separators and unbounded downloads of tiny parts: the focused command suite reported `33 pass`, `9 fail` before correction and `42 pass`, `0 fail` after correction. The new synthetic fixtures cover empty plain-text and HTML parts around images, the exact byte budget without unused separators, and 50, 51 and 1,000 selected parts through both personal and portable configurations. The latter cases make exactly 50 downloads, preserve the last allowed paragraph and flag any skipped parts. The personal typecheck also passed. These checks extend the evidence for `adapter-reply-detail-verified` (Refs #89).

## Base merge verification

The node #89 base merge retains explicit account grants, direct IMAP flags, readable alternative fallback, related-part root selection and safe failure diagnostics from main, together with the bounded multipart reader. Unsupported or empty bodies return a silent typed `failed`; thrown provider failures print only a fixed stage diagnostic. HTML and truncated bodies retain quotations inline. Both command fixture suites remain: `test/mail-detail-command.test.ts` retains main's tests, and `test/mail-detail.test.ts` covers personal and portable configuration and the read limits. Added regressions preserve the `Archiv` folder fallback, case-insensitive Inbox handling and rejection of duplicates appearing after a folder is reopened.

On this host, the focused command suites passed all 49 tests. Root and personal typechecks passed. The final `bun test && bunx tsc --noEmit` passed with 563 tests passed, 18 existing macOS binary tests skipped and zero failures. Independent read-only review found no remaining merge blockers. All mail fixtures are synthetic. Refs #89.
