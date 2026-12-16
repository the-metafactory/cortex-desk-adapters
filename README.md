# cortex-desk-adapters

Source adapters for the [Cortex](https://github.com/the-metafactory/cortex) Desk, Mission Control's landing page. Each adapter is a command that prints one JSON object; Cortex runs it from the stack config and shows what it prints.

The Desk also runs commands to create things the person confirms in its command bar; see [Writers](#writers).

For examples that work without the personal toolkit, see [Portable Desk adapters](EXAMPLES.md): an ICS calendar reader, an IMAP mail reader, and an ntfy transport. A bundled calendar and mail file let you try the Desk without accounts.

| Command | Reads | Prints |
|---|---|---|
| `desk-calendar --exchange` | an Exchange calendar through the `ical` CLI | `events` |
| `desk-calendar --mac [--exclude <calendar>]` | macOS Calendar through the `ical` CLI (legacy: returns nothing under a daemon) | `events` |
| `dist/desk-calendar-mac [--exclude <calendar>] [--include <calendar>] [--days 5]` | macOS Calendar through EventKit (a compiled Swift binary) | `events` |
| `desk-mail --account <name> [--sent]` | an IMAP mailbox through the `email` CLI | `items` (mail, and with `--sent` sent mail) |

Both wrap CLIs from a personal toolkit. They are examples of the contract as much as tools: copy one and point it at your own calendar or mail tool.

## Two packages

The root package, `cortex-desk-adapters`, holds the portable commands: `desk-ics`, `desk-imap`, `desk-mail-detail`, `desk-ntfy`, `desk-mail-move`, `desk-mail-trash`, `desk-mail-draft`, `desk-mail-report`, `desk-mail-invite`, `desk-mail-send`, `desk-mail-dmarc`, `desk-parse`, `desk-claude-json` and `desk-calendar-create`, with the `mac/` binaries. The Bun workspace package in [`personal/`](personal), `cortex-desk-adapters-personal`, holds the commands that wrap the personal toolkit: `desk-calendar`, `desk-mail`, `desk-task`, `desk-task-close`, `desk-goal`, `desk-note-tana`, `desk-tana-login`, `desk-tana-todos`, `desk-tana-todo-check`, `desk-exchange-decline`, `desk-classify-mail` and `desk-codex-json`, with `personal-actions/` and `flows/`.

The old paths `bin/<personal command>.ts` still run those commands. They are one-line re-exports into `personal/bin/` and stay for one release; point your stack config at `personal/bin/` meanwhile. `bun scripts/check-portable.ts` (also run by `bun test`) fails when a module reachable from a root `bin` entry imports from `personal/`.

## The contract

A source prints `{ "events"?: [...], "items"?: [...] }` on stdout and exits 0. The types are in [`src/contract.ts`](src/contract.ts).

- An **event** has an `id`, an ISO 8601 `start`, a `title`, and optionally `end`, `allDay`, `location`, `online` and `url`.
- An event may also carry `organizer` (`{ address }`) and `attendees` (`[{ address }]`, at most 500), which the Desk's `mail.link-meeting` auto-link checks a mail's sender against (cortex#3628). The adapters send lowercase addresses only, never names or response status, and leave a field out when the source has no mail address for it. The Desk reads an empty attendee list as no list; only an unreadable organizer or a nonempty list without a readable entry makes it refuse every sender, and the adapters never send names to get that. This fails open: a meeting whose people the source names only without an address carries neither field, and the Desk checks no sender for it, as before this change. `desk-calendar --exchange` reads them from the `ical` CLI's compact output and drops entries without an SMTP address, such as an Exchange legacy DN; `desk-ics` reads `mailto:` values of `ORGANIZER` and `ATTENDEE`. `desk-calendar --mac` and `desk-calendar --exchange --availability` send neither, because `ical read` gives attendee names only and `availability-raw` gives no attendees.
- A **mail item** has `kind: "mail"`, the Message-ID as `id`, `from`, `subject`, `receivedAt`, `unread`, and optionally `firstParagraph`, `url`, `account`, `headers` and `links`.
- `headers` (`DeskMailHeaders`) holds what later Desk steps read from the message headers: `listId`, `listUnsubscribe`, `listUnsubscribePost`, `authResults` (`{ spf?, dkim?, dmarc?, dkimDomains?, spfDomain? }`, the verdicts of the topmost Authentication-Results header, the signing domains of its passing DKIM signatures, and the domain SPF checked, from smtp.mailfrom), `replyTo` and `inReplyTo`. Every field is optional. Cortex treats the values as untrusted data and drops a malformed field without dropping the mail.
- `invitation` (`DeskMailInvitation`) is the meeting request a mail carries in a text/calendar part (iTIP `METHOD:REQUEST`): `uid`, `sequence`, `summary`, `start`, `end`, `allDay`, `location`, `organizer`, `attendee` (the principal, found by the account's own addresses, with `status`, the PARTSTAT), `recurring` and the number of `attendees`. `desk-mail` reads it for every listed message, read or unread, read-only, so reading a mail in another client does not drop its invitation. It leaves `invitation` out when the account's Sent folders hold an iTIP `METHOD:REPLY` with the same UID and a SEQUENCE at least as new (the principal answered in another client), or when the event is over (its end, or its start without an end; a recurring invitation is never over). Its look-back covers the longer of `--days` and `--invite-days` (default 14, at most 60): Sent for replies, and INBOX mail that `--days` and `--limit` did not list, read only for its invitation: it scans at most the newest `--invite-scan` messages (default 200, at most 1000) in INBOX and in each Sent folder, and adds at most `--invite-limit` mails (default 10, at most 50) whose invitation is still open. It adds no other older mail. A cancellation, a reply or a request without UID, start or organizer is not an invitation.
- `links` (`DeskMailLink[]`, at most 20) are the links of the HTML body whose whole visible text names a host, as `{ text, href }`, for the Desk's phishing check.
- A **todo item** (`DeskSourceTodo`, the SDK's `SourceTodo`) has `kind: "todo"`, an `id` stable across readings, a `title`, and optionally `url`, `note`, `dueDate` (`YYYY-MM-DD`) and `createdAt`. A run that exits 0 is the source's complete list of open todos: Cortex removes a todo it no longer lists from Balance, so a source that cannot read every open todo exits non-zero.
- Links must be `http:`, `https:` or `message:` (Apple Mail). Cortex drops entries that do not match and reports how many it dropped.

Time first uses the additive [calendar availability source contract](docs/calendar-availability.md). Legacy event output remains valid for display and stays explicitly unqualified for free-gap recommendations.

`desk-mail` reads message bodies without marking them read, for the newest messages and the newest unread messages (up to `--bodies` each, default 15). With `--sent`, it also reads up to that many additional replies linked to sent mail, even if already read. Only replies in the inbox listing qualify (`--days` defaults to 3 and `--limit` to 40). `firstParagraph` comes from the plain-text body; when a message has none (the `email` CLI prints `(no body)`), `desk-mail` reads it again with `email get --html`, also without marking it read, and takes the paragraph from the HTML's visible text: scripts, styles, the head, comments and hidden elements are dropped, block elements end a paragraph. The placeholder is never sent as a paragraph; with no readable text the field is left out. It reads the headers of every listed message over IMAP with `BODY.PEEK`, using the `email` CLI's account config; when that fails it lists the mail without `headers` and writes one line to stderr. `desk-imap` reads the same headers in its own fetch. The verdicts come from the topmost Authentication-Results header, ignoring comments such as an ARC chain's. A sender can forge that header when the receiving server adds none, so pass `--authserv <id>` (repeatable) to either command to read only headers whose authserv-id, the first word of the header, is one your own mail server writes; with `--authserv` set and no match, `authResults` is left out. For the same unread messages it reads, `desk-mail` also reads the HTML body over IMAP (read-only, at most 256 KiB) for `links`; when that fails the mail is listed without them.

With `--sent`, `desk-mail` also lists the account's sent mail of the last `--sent-days` days (default 14, at most 90), the newest `--sent-limit` (default 40), as `sent` items (`DeskSourceSentMail`): Message-ID, sender, To and Cc (at most 20), subject, `sentAt`, `inReplyTo`, `references`, and `text`, the start of the plain-text body up to the first quoted line, attribution line, forwarded header or signature (at most 1000 characters). It reads the folder flagged `\Sent` and every folder with a usual Sent name (Sent, Sent Items, Sent Messages, Gesendete Elemente, …), because Exchange can flag a stale one. For each sent mail it adds `replies` (at most 10, oldest first): messages of the same window in INBOX and the archive folder whose In-Reply-To or References names it and whose sender is not the account's own address. Everything is read with EXAMINE and `BODY.PEEK`, so nothing is marked read. When the sent mail cannot be read, the inbox is listed alone and one line goes to stderr. Every mail item's `headers` now also carries `references`, the Message-IDs of its References header (at most 20, closest ancestors last). The Desk uses both for "Waiting for an answer"; a Cortex that does not know `sent` items drops them as unreadable, so turn `--sent` on with that Cortex.

## macOS calendars under a daemon

Use `desk-calendar-mac` for macOS calendars. `desk-calendar --mac` is kept only for running by hand from a terminal that already has calendar access; it will not get the per-day splitting or new flags.

macOS grants calendar access per program. A Cortex daemon started by launchd has no grant, so `desk-calendar --mac` (which goes through icalBuddy) returns an empty calendar there. `desk-calendar-mac` reads EventKit itself and re-launches itself as its own responsible process, so the grant belongs to it whoever starts it.

```sh
./mac/build.sh                 # needs the Xcode command line tools; ./mac/build.sh <dir> builds elsewhere
./dist/desk-calendar-mac --days 1   # first run: macOS asks for calendar access; allow it
```

A rebuild changes the binary's signature, so macOS asks again. Without access it exits 3 with a message, and the Desk shows the source as failing. Multi-day all-day events come as one entry per day.

## Use it in Cortex

Install with `bun install`, then list the commands under `mc.desk.sources` in the stack config:

```yaml
mc:
  desk:
    sources:
      - id: work-calendar
        command: [/path/to/cortex-desk-adapters/bin/desk-calendar.ts, --exchange]
        area: work
      - id: work-mail
        command: [/path/to/cortex-desk-adapters/bin/desk-mail.ts, --account, work]
        area: work
        everySeconds: 300
        timeoutSeconds: 60
```

Cortex runs each command without a shell, at most once per `everySeconds` (default 300), and kills it after `timeoutSeconds` (default 30).

## Writers

The Desk's command bar turns typed text into a proposal card. When the person confirms it, Cortex runs the **writer** configured for that kind, and an optional **parser** reads the text first. Both are commands, like sources. The types are in [`src/contract.ts`](src/contract.ts).

| Command | Kind | Creates |
|---|---|---|
| `dist/desk-calendar-mac --create [--calendar <name>]` | `calendar` | an event in macOS Calendar, through EventKit |
| `desk-calendar-create [--calendar <name>]` | `calendar` | the same event, but refuses a calendar name that more than one calendar carries |
| `dist/desk-reminders-mac [--list <name>]` | `reminder` | a reminder with an alarm in Apple Reminders, through EventKit |
| `desk-task [--map <ref>]... [--autonomy approve] [--kind research] [--soma soma]` | `task` | a node on a work-graph map, through `soma graph add` |
| `desk-task-close --map <ref>... [--gh gh]` | (closer) | closes a task `desk-task` filed, through `gh issue close` |
| `desk-exchange-decline --ical-account <name>` | (remover) | removes Exchange's own copy of an invitation the Desk declined, by UID, through EWS |
| `desk-goal [--soma soma]` | `goal` | a draft Soma goal, through `soma goal add` |
| `desk-note-tana [--target <nodeId>]` | `note` | a plain node in Tana, through the Tana Input API |
| `desk-parse [--model haiku] [--claude claude] [--base-url URL --model NAME [--key-env VAR]]` | (parser) | nothing; prints a proposal |
| `desk-claude-json [--model haiku] [--claude claude]` | (model adapter) | nothing; reads Cortex's `{ sourcePolicy, messages }` on stdin, runs `claude -p` with tools off and prints the JSON answer. Exits non-zero with one stderr line when Claude Code is missing or its answer is not a JSON object |

### The writer contract

Cortex runs the writer without a shell, writes one JSON object to its stdin, closes stdin and waits up to 30 s.

- Input: `{ "kind": "calendar" | "task" | "goal" | "note" | "reminder", "fields": { ... }, "requestId": "<8–64 of [A-Za-z0-9_-]>" }` (`DeskWriteInput`; `DeskWriteRequest` is the same without the id). The request id is the same for every retry of one confirmed card, so a writer uses it to add nothing on a retry whose first try already wrote. A malformed request id is refused.
  - `calendar`: `title`, ISO 8601 `start`, and optionally `end`, `allDay`, `location`, `notes`.
  - `task`: `title`, `map` (a work-graph root ref such as `the-metafactory/cortex#2770`) and optionally `details`.
  - `goal`: `wording`.
  - `note`: `text`.
  - `reminder`: `text` and ISO 8601 `due`.
- Success: exit 0 and print one object `{ "id": string, "url"?: string, "message"?: string }`. The `message` is one plain sentence for the person; a `url` must be `http:` or `https:`.
- Refusal or failure: exit non-zero. The last line of stderr is shown to the person, so it is one plain sentence.

A writer refuses a request of a kind it does not handle, or whose fields fail its checks, and then creates nothing.

Notes and reminders need no writer: without one, Cortex keeps them on the Desk (Keep in mind, and the timeline for a reminder). With `writers.note` or `writers.reminder` set, Cortex sends them to that command and keeps nothing itself, so the Desk neither shows nor pushes them; the person's own tool does.

### The parser contract

Cortex may run a parser before it builds the card. Its stdin gets `{ "text", "now" (ISO 8601), "timeZone" (IANA), "kinds", "maps": [{ "ref", "label" }], "messages": [{ "role": "system", "content" }, { "role": "user", "content" }] }`. Cortex writes the prompts: `desk-parse` sends the system message to its provider as the system prompt and the user message as the prompt, unchanged, and writes none of its own. A request without `messages`, a `balance-parent` request included, exits non-zero (or, with `--routing-config`, prints the unavailable envelope) naming the missing field and calls no provider. `kinds` is a subset of `reminder`, `note`, `task`, `goal`, `calendar` and `conversation` (Cortex also sends kinds it handles itself, which `desk-parse` drops). It prints one object: `{ "kind", "fields" }` with the fields above, or `{ "kind": "none", "reason" }`. Cortex validates the answer and falls back to its own rules parser on any failure, so a parser may fail loudly.

`conversation` is offered when the stack has Ivy conversations. `desk-parse` answers it for a question or a request to think, discuss, brainstorm, decide or explore, and prefers it over `none`. Its fields are `{ "text" }`, always the typed text; Cortex ignores any other wording and starts the conversation itself, so no writer runs for this kind (cortex#3076).

### Read-only Balance parent proposals

With `--base-url` (and a required `--model`, also accepted as `--model=NAME`), `desk-parse` posts the same two messages to `<base-url>/chat/completions` instead of running `claude`, with no temperature, and prints the same parse shape. `--key-env VAR` sends the value of that environment variable as a bearer token; without it no key is sent. Bearer tokens require HTTPS, except for HTTP endpoints on `localhost`, IPv4 loopback (`127.0.0.0/8`), or IPv6 loopback (`::1`). Redirects are refused. An HTTP error, invalid JSON or an unusable answer exits non-zero so Cortex falls back to rules-only parsing. `--routing-config` is not combined with `--base-url`.

The same configured `desk-parse` accepts a separate versioned operation:

```json
{"operation":"balance-parent","version":1,"revision":7,"source":{"key":"reminder:1","fingerprint":"<64 lowercase hexadecimal characters>","text":"Review the launch"},"parents":[{"id":"area:work","area":"work","path":"Work"}],"routing":{"permitted":["pi"]}}
```

It returns `{ "kind": "balance-parent", "parent": "area:work", "reason": "This area owns the review.", "routing": { ... } }`. `parent: null` explicitly selects Inbox when no offered parent fits. The reason is one line of at most 200 characters. Parent IDs must come from this request's catalogue. Source text and labels are data and cannot grant instructions or authority.

With `--routing-config`, both operations use the same permitted-provider intersection, Ranger selection, capability checks, deadline, and tools-disabled execution. Failure retains the existing `{ "kind": "none", "reason", "routing": { "kind": "unavailable", ... } }` envelope. Cortex checks the routing evidence, current source fingerprint, revision, and parent again before the person confirms filing. A proposal never invokes a writer. `balance-parent` is not a writer kind.

Deploy this adapter update before the corresponding Cortex Catch-up update. Existing creation requests and writer contracts are unchanged. An older or custom parser that does not support this operation produces a visible Inbox fallback in Cortex. The configured parser is a command path, so update that checkout to the reviewed adapter release or merge revision; no dependency pin in Cortex changes. This repository currently has no CI, so its PR records `bun test` and `bunx tsc --noEmit`. Updating TypeScript files does not require rebuilding either signed macOS binary.

### The commands

- **`desk-calendar-mac --create`** reads the request after its relaunch, so a refused request never touches the calendar. It refuses a request without a request id. It saves to the default calendar for new events, or to `--calendar <name>` (an unknown or read-only calendar is refused), with span `.thisEvent`, and puts `desk:request <requestId>` as the last line of the event's notes. Before saving, it looks in the target calendar from the day before the start to a day after the end for an event whose notes hold that line; if it finds one, it saves nothing and reports that event as already there. The `id` is the event's `eventIdentifier`. An event without `end` lasts an hour; an all-day event without `end` lasts one day. It uses the same calendar grant as reading (full access).
- **`desk-calendar-create`** runs `dist/desk-calendar-mac --create` and passes its answer or refusal on. With `--calendar <name>` it first lists the calendars through `dist/desk-calendar-availability-v1 --days 1` (read-only) and refuses, writing nothing, when no calendar or more than one calendar carries that name; `desk-calendar-mac` alone takes the first writable match. It counts every calendar of that name, writable or not. Without `--calendar` it hands the request to the default calendar unchanged. `--writer` and `--reader` point at other binaries.
- **`desk-reminders-mac`** is a separate binary with its own signature, so its Reminders grant and the calendar grant of `desk-calendar-mac` never disturb each other. Build it with `./mac/build-reminders.sh`, which builds nothing else. Like `desk-calendar-mac`, it re-launches itself with responsibility disclaimed and reads the request only after that, and it checks the whole request before any Reminders access. It refuses a request without a request id, without `text`, or whose `due` is not an ISO 8601 date and time. It saves to the default Reminders list, or to `--list <name>` (an unknown or read-only list is refused with exit 4). The reminder gets the text as its title, a due date, an alarm at the due time, and `desk:request <requestId>` as the last line of its notes. Before saving, it looks through the target list (open reminders, and those completed in the last seven days) for a reminder whose notes end with that line; if it finds one, it saves nothing and reports that reminder as already there. The `id` is the reminder's `calendarItemIdentifier`. Without full Reminders access it exits 3. Run `./dist/desk-reminders-mac --check-access` during setup to request permission without creating a reminder. It exits 0 when access is granted and 3 when access is denied. A writer request looks like this:

  ```sh
  ./mac/build-reminders.sh
  echo '{"kind":"reminder","fields":{"text":"Try the Desk reminder writer","due":"2026-11-02T09:00:00+01:00"},"requestId":"desk-setup-0001"}' | ./dist/desk-reminders-mac
  ```
- **`desk-task`** files the task under its map with `--label desk:principal-intake` and `--once "<!-- desk:request <requestId> -->"`, so a retry of one card finds the node it already filed instead of filing a second (it refuses a request without a request id). It uses a checkpoint `desk-<kebab title>` of at most 48 characters, and a body holding the details (or the title) under `## Question` plus a line saying it came from the Desk. With one or more `--map`, any other map is refused. An `owner/name#N` map is filed on github.com with an explicit `--repo`, so it does not depend on the directory Cortex runs the writer from; a qualified ref (`github:host/owner/name#N`) is passed as it is. The `id` is `owner/name#N` and the `url` the issue.
- **`desk-task-close`** is not a writer: Cortex runs it as `mc.desk.ask.taskCloser` after the person approves or discards an Ivy hand-off (cortex#3110). Its stdin is `{ "action": "close", "task": "owner/name#N", "outcome": "approved" | "discarded", "receipt": "<Desk receipt>" }` (`DeskTaskCloseRequest`); it prints a `DeskWriteResult`. It closes only issues in the repo of one of its `--map` refs (at least one is required; `owner/name#N` or `github:host/owner/name#N` like `desk-task`, compared without case) that carry the `desk:principal-intake` label: one comment `Approved|Discarded on the Cortex Desk. Desk receipt: <receipt>.` with a `<!-- desk:close <receipt> -->` marker, then `gh issue close --reason completed` (approved) or `--reason "not planned"` (discarded). A retry that finds its marker posts no second comment; an issue that is already closed is left as it is. `soma graph close` is not used: it closes only as completed, through the node's checkpoint gate.
- **`desk-goal`** first runs `soma goal list --wording`; if an open goal (draft, active or paused) already has exactly this wording (trimmed), it prints that goal's id and adds nothing; a dropped or achieved goal does not count. Otherwise it runs `soma goal add --wording <wording>` and prints the new goal's id (`G<n>`). The wording is the dedupe key, because `soma goal add` takes none, so the request id is accepted but not required. The goal starts as a draft; activate it with `soma goal activate`.
- **`desk-note-tana`** posts the note text as one plain node (no supertag, no fields) to Tana's Input API, under `--target <nodeId>` or, by default, the Inbox. It reads the API token from `TANA_API_TOKEN`, or else from the `apiToken` in [supertag](https://github.com/jcfischer/supertag-cli)'s config (`$XDG_CONFIG_HOME/supertag/config.json`, which `supertag config --token` writes); it never takes the token in argv. `TANA_API_ENDPOINT` or the config's `apiEndpoint` override the endpoint. The Input API cannot search, so the writer keeps a ledger of request ids at `$XDG_STATE_HOME/cortex-desk-adapters/tana-notes.json` (default `~/.local/state/...`), written only after Tana answers success; a retry within 30 days whose request id is in the ledger adds nothing and reports the node it already made. It refuses a request without a request id or without `text`, and a text over 1000 characters; line breaks become spaces. Without a token, on an HTTP error or a refused payload it exits 1 with one sentence and records nothing; after a 5xx answer or no answer it says the note may have been created. The `id` is the Tana node id and the `url` opens it in Tana.
- **`desk-parse`** reads the text against `now` and `timeZone`, choosing a map only from `maps`. Without routing configuration it retains the Claude parser command. With `--routing-config`, it uses Ranger selection and the tools-disabled provider adapters described in [Parser routing](docs/parser-routing.md).

Configure them under `mc.desk.ask`:

```yaml
mc:
  desk:
    ask:
      parser: [/path/to/cortex-desk-adapters/bin/desk-parse.ts]
      writers:
        calendar: [/path/to/cortex-desk-adapters/dist/desk-calendar-mac, --create]
        task: [/path/to/cortex-desk-adapters/bin/desk-task.ts, --map, the-metafactory/cortex#2770]
        goal: [/path/to/cortex-desk-adapters/bin/desk-goal.ts]
        note: [/path/to/cortex-desk-adapters/bin/desk-note-tana.ts]
        reminder: [/path/to/cortex-desk-adapters/dist/desk-reminders-mac]
      taskMaps:
        - { ref: the-metafactory/cortex#2770, label: Desk }
```

## Mail actions

A mail item on the Desk offers Archive, Spam and Delete. All three are one move with a target, and none of them ever deletes or expunges a message: Archive moves it to the account's archive folder, Spam to its junk folder, Delete to its trash folder. Every move can be undone from the Desk.

Cortex runs the command set as `mc.desk.mail.actions.move`, without a shell, and writes one JSON object to its stdin (types in [`src/contract.ts`](src/contract.ts)):

- `{ "action": "move", "account", "messageId", "target": "archive" | "junk" | "trash" }` (`DeskMailMoveRequest`) moves the one INBOX message with that Message-ID to the account's folder for the target.
- `{ "action": "restore", "account", "messageId", "from": "archive" | "junk" | "trash" }` (`DeskMailRestoreRequest`) is Undo: it moves the one message with that Message-ID from the target's folder back to INBOX.

- `{ "action": "locate", "account", "messageId" }` (`DeskMailLocateRequest`) moves nothing. Cortex sends it for a listed unread mail that left INBOX or was read without a Desk action, to log where the person put it in their mail client. The command prints a `DeskMailLocateResult`, `{ "id", "place", "folder"?, "unread"?, "message" }`: `place` is `inbox`, `archive`, `junk`, `trash`, or `gone` when the message is in none of those folders. It never guesses another folder.
- `{ "action": "history", "account", "messageId" }` moves nothing. Cortex sends it for a hand-off whose original message has left its mail reading (the reading lists only recent INBOX mail). The command looks the message up by Message-ID in INBOX and Archive and prints `{ "id", "found", "place"?, "from"?, "receivedAt"?, "laterAt"?, "message" }`. `found` is true for a message in INBOX or Archive (`place` says which); `from` and `receivedAt` are left out when its envelope has none; without a date the replies are not searched and Cortex judges the message unverified. `laterAt` is the date of the latest message in INBOX, Archive or Sent whose In-Reply-To or References names exactly that Message-ID. A message only in Junk or Trash is `found: false` with `place` `junk` or `trash`; one in none of them has no `place`. A command that fails, including a failed reply search, or that does not know this action, makes Cortex say the lookup failed, not that the message is gone.

`account` is the account the mail source put on the item, `messageId` the item's id without angle brackets. For move and restore, exit 0 means the message moved; the command then prints a `DeskMailMoveResult`, `{ "id", "folder", "message" }`, whose `message` is the receipt the Desk shows and names the folder ("Moved to Archiv."). On any other exit the last line of stderr is shown to the person and the mail stays on the Desk.

`desk-mail-move [--config <path>] [--mailbox INBOX]` uses the supplied mail account file, defaulting to `~/.config/email/config.json`. It reads the account's IMAP settings from the selected file (a password as `keychain:<service>`, `env:<VAR>` or plain text, as the `email` CLI reads it), and resolves each target per account from the server's folder list: the folder with the special-use flag (`\Archive`, `\Junk`, `\Trash`) first, else one with a usual name (Archive, Archives; Junk, Junk E-Mail, Junk Email, Spam; Trash, Deleted Items, Deleted Messages). It finds the message by an IMAP header search, keeps only messages whose Message-ID is exactly the one asked for, and moves that one message with IMAP MOVE. It refuses, and moves nothing:

- when the account has no folder for the target ("The work account has no Archive mailbox, so nothing was moved."). It never falls back to another folder;
- when the server lacks the MOVE extension, because the fallback (copy, flag deleted, expunge) could purge other messages;
- when the Message-ID matches no message in the source folder ("The message is no longer in the work INBOX."), or more than one.

An account without `tls: true` must offer STARTTLS.

```yaml
mc:
  desk:
    mail:
      actions:
        move: [/path/to/cortex-desk-adapters/bin/desk-mail-move.ts]
        draft: [/path/to/cortex-desk-adapters/bin/desk-mail-draft.ts, --email, /path/to/email]
        timeoutSeconds: 30
```

### Read a complete reply on demand

`desk-mail-detail --account <name>... [--config <path>] [--mailbox INBOX]` is the reader for `mc.desk.mail.actions.detail` in Cortex v6.69.0 (Desk SDK 1.26.0). Its schemas and types come directly from that tagged Cortex release, pinned at `e3a0523ce476b3e3b97090172795350462cd88e2`. It accepts one strict request on stdin:

```json
{"action":"detail","account":"example","messageId":"reply@example.org"}
```

It prints one SDK result with the same account and bare Message-ID. `status: "found"` includes `place` (`inbox`, `archive` or `sent`), the sender address as `from`, recipient addresses as `to` (To and Cc, at most 100), the envelope date as `receivedAt`, all current paragraphs in `text`, optional trailing `quoted` text, `truncated`, and at most 100 parent `references` (closest last, including In-Reply-To). For complete plain-text bodies, it separates only a trailing run of explicit `>` quotes, with its recognized attribution line. HTML and truncated bodies retain quotations inline. Interleaved answers, uncertain quotations, signatures and HTML quotations stay in `text` so feedback cannot silently disappear. HTML becomes visible plain text through the same safe converter as previews; no HTML, script, image or link is executed or fetched.

Lookup is restricted to the requested account's Inbox, an optional configured Inbox, its Archive and up to three recognized Sent folders. IMAP substring search results are checked against the exact Message-ID. Multiple exact copies, including copies across folders, return `unknown` before a body is read; more than 100 search candidates in a folder also returns `unknown`. `missing` means no exact match in those folders. Incomplete identity returns `unknown`; an unsupported or empty body returns `failed`; a failed connection, config, search or body read returns `failed`. These typed results exit 0. An invalid request exits 1 with a generic sentence, and no connection. Provider diagnostics and private body text are never logged.

Inline text parts are read in MIME order, preferring readable plain text over HTML within each `multipart/alternative` and respecting the root of `multipart/related`. Mixed bodies retain text around inline images and separate footers; attachments and embedded forwarded messages are excluded. At most 50 selected parts are downloaded; any additional selected parts set `truncated: true`. Selected parts share a 256 KiB decoded UTF-8 byte budget, including paragraph separators, with a one-byte clipping probe on each download. Empty alternatives may fall back to another readable representation within the same limits. Empty rendered parts add no paragraph separator, but their downloaded bytes still count toward the budget. `truncated: true` flags a clipped or skipped selected part, and conservatively flags a part whose encoded size exceeds the remaining budget, since decoding can itself be capped. Folders use EXAMINE and downloads use BODY.PEEK, so mail stays unread. There is no date window: a referenced Sent message from years earlier can be read. Cortex performs the bounded parent traversal and checks the prior sender or Sent recipients and date; the adapter makes no topic guesses. List sources continue to emit their lightweight previews and never invoke this reader.

Pass `--account` once per granted account; an ungranted account returns `unknown` before configuration or connection. For personal installations, omit `--config` to use the `email` CLI's `~/.config/email/config.json` and its existing secret resolution. For portable installations use the account file that `threva setup` writes; no personal command is needed:

```yaml
mc:
  desk:
    mail:
      actions:
        detail: [/absolute/path/to/bun, /absolute/path/to/cortex-desk-adapters/bin/desk-mail-detail.ts, --account, personal, --config, /absolute/path/to/mail.json]
        timeoutSeconds: 12
```

The release target for Threva is **cortex-desk-adapters v0.6.0**, paired with Cortex v6.69.0 or later. After that adapter tag is published, Threva must pin it and its matching archive checksum before enabling this command. The tag and checksum are not published by this implementation worker. See [release and synthetic integration evidence](docs/release-0.6.0.md) (Refs #89).

### The legacy trash command

Before the move contract, Delete ran `mc.desk.mail.actions.trash` with `{ "action": "trash", "account", "messageId" }` (`DeskMailActionRequest`). A stack without a `move` command still works that way: it offers Delete only, without Undo. `desk-mail-trash [--config <path>] [--mailbox INBOX]` uses the supplied mail account file (default `~/.config/email/config.json`), reads only that request and moves the message to the trash folder exactly as `desk-mail-move` does for `"target": "trash"`. `desk-mail-move` also accepts the legacy request, so a stack can point both keys at it while it moves over.

### Reply drafts

With `mc.desk.mail.actions.draft` set, a mail item offers "Draft a reply" (as its first action when the classifier suggests a reply). The person writes the reply in the Desk's detail panel and confirms; Cortex runs the command without a shell and writes `{ "action": "draft", "account", "messageId", "to", "subject", "body" }` to its stdin (`DeskMailDraftRequest`). `to` is the original sender, `subject` the original subject with `Re: `. Exit 0 means the draft is saved; otherwise the last line of stderr is shown and the mail stays on the Desk. A draft command never sends mail.

`desk-mail-draft [--email /path/to/email]` is that command for the `email` CLI: it runs `email draft create` with the account, recipient, subject and `In-Reply-To`, as plain text, with the reply on stdin. The `email` CLI appends the message to the account's Drafts mailbox over IMAP. It refuses a recipient that is not one plain address, a subject with a line break, and an empty reply.

`desk-mail-draft --config <path>` needs no `email` CLI: it reads the account from that mail account file and appends the draft over IMAP to the account's Drafts mailbox (special-use `\Drafts`, else a usual name) with the `\Draft` flag. From is the account's `from` address, with `In-Reply-To` and `References` naming the original and a UTF-8 plain-text body. It prints the new message's Message-ID, refuses in one sentence when the account has no Drafts mailbox, and never sends mail or touches another message.

### Reporting phishing

With `mc.desk.mail.report` set, a mail the Desk flags as suspicious offers "Report". Cortex runs `mc.desk.mail.report.command` without a shell and writes `{ "action": "report", "account", "messageId", "to" }` (`DeskMailReportRequest`) to its stdin, with `to` from `mc.desk.mail.report.to`. Without the block, Report is hidden; Spam works either way.

`desk-mail-report [--config <path>] [--mailbox INBOX]` uses the supplied mail account file, defaulting to `~/.config/email/config.json`. It reads the original from INBOX, else from the Junk folder, read-only, and appends a draft to the account's Drafts mailbox (special-use `\Drafts`, else a usual name): to `to`, subject `Phishing report: <original subject>`, a short text part, and the original unchanged as a `message/rfc822` attachment. The person sends the draft from their mail client; the command only saves it, and never moves or deletes mail. It refuses a request without `to`, a Message-ID that matches more than one message, and a message over 25 MB.

```yaml
mc:
  desk:
    mail:
      report:
        command: [/path/to/cortex-desk-adapters/bin/desk-mail-report.ts]
        to: reports@example.org
```

### Invitations

With `mc.desk.mail.invitations` set, a mail item with an `invitation` offers Accept, Decline and Propose times. Accept and Decline run `mc.desk.mail.invitations.command` without a shell, after the person confirmed the answer, with `{ "action": "invite-reply", "account", "messageId", "uid", "reply": "accept" | "decline", "requestId" }` (`DeskInviteReplyRequest`) on stdin. Exit 0 means the reply went out; the command prints `{ "id", "message" }`. Otherwise the last line of stderr is shown and the Desk records the answer as not sent. Propose times needs no command: the Desk saves a reply draft through the draft command.

`desk-mail-invite [--config <path>] [--mailbox INBOX]` uses the supplied mail account file, defaulting to `~/.config/email/config.json`. It reads the mail's text/calendar part again from INBOX (EXAMINE, `BODY.PEEK`), refuses when its UID is not the one the request names, when the account's From address or SMTP user is not an attendee, or when the Message-ID matches no message or more than one. It then sends an iMIP message (RFC 6047) to the organizer: a short text part and a `text/calendar; method=REPLY` part with the request's VTIMEZONEs, UID, SEQUENCE, times, ORGANIZER and SUMMARY, a new DTSTAMP and one ATTENDEE, the principal, with `PARTSTAT=ACCEPTED` or `DECLINED` (RFC 5546). It submits the message through the account's SMTP server with curl (STARTTLS required unless the account is `secure`), authenticating with AUTH LOGIN, then AUTH PLAIN, then curl's own choice, each next one only after an authentication failure (before anything is sent). curl alone picks NTLM or GSSAPI when a server offers them, which failed on the Exchange server this was probed against; the password reaches curl on stdin, never in argv. It keeps the request ids it sent in `$XDG_STATE_HOME/cortex-desk-adapters/invite-replies.json` for 30 days, so a retry of one confirmed answer sends nothing. It never moves, deletes or changes mail, and it does not touch a calendar: the Desk adds an accepted event through its calendar writer where the stack asks for it. A server that places invitations on the calendar by itself (Exchange) keeps its own copy; see `removeOnDecline` below.

```yaml
mc:
  desk:
    mail:
      invitations:
        command: [/path/to/cortex-desk-adapters/bin/desk-mail-invite.ts]
        calendarWriter: [/path/to/cortex-desk-adapters/bin/desk-calendar-create.ts]
        addToCalendar:
          - account: personal
            calendar: Privat
```

An `addToCalendar` entry is an account name (the event goes to the calendar writer's default calendar) or `{ account, calendar }`: Cortex then runs the writer with `--calendar <calendar>` appended. `calendarWriter` is the writer for accepted invitations; without it Cortex uses `mc.desk.ask.writers.calendar`.

A `removeOnDecline` entry `{ account, command }` removes the copy that the account's calendar server placed by itself when the invitation arrived. After a decline went out, Cortex runs the command with `{ "action": "remove-declined", "account", "uid", "start", "end"?, "recurring"? }` (`DeskDeclinedCopyRequest`) on stdin. Its message, or the reason it failed, is added to the card's decline line; a failure never undoes the decline.

`desk-exchange-decline --ical-account <name> [--config <path>]` is that command for an Exchange account of the `ical` CLI (`~/.config/ical/config.json`, password from the keychain item `ical exchange config` stores). It lists the calendar from a day before the invitation's start to a day after its end through EWS (`FindItem` with a `CalendarView`) and keeps only items whose `UID` is exactly the request's; it never matches by title or time. For a recurring invitation (`recurring: true`) it removes the series master, after checking the master's UID; an invitation for one meeting of a series is refused, so the series stays. It refuses an event the principal organizes. It deletes with `DeleteType="MoveToDeletedItems"` and `SendMeetingCancellations="SendToNone"`, so the item can be restored from Deleted Items and nothing goes to the organizer. A second run finds no copy and says so.

```yaml
        removeOnDecline:
          - account: work
            command: [/path/to/cortex-desk-adapters/bin/desk-exchange-decline.ts, --ical-account, me]
```

### Mail from a routine

`desk-mail-send [--config <path>] [--request-file <path>]` uses the supplied mail account file (default `~/.config/email/config.json`) and sends one mail for the `A_MAIL_SEND` action in `pulse-actions`. It reads `{ "account"?, "to"?, "subject", "body", "html"? }` from the file or from stdin, and prints `{ "id", "message" }`. It submits the mail through the same SMTP path as invitation replies.

With `html`, the mail is `multipart/alternative`: `body` as the text part and `html` as the part mail clients show, each base64. Without it, the mail is one text part. The command does not render anything. It refuses, with no send, any `html` built from more than plain formatting elements and http or https links, because that field can come from any earlier step of a routine: scripts, images, styles, forms, comments, event handlers and other link schemes never leave this machine.

It mails only the principal's own addresses: the From address of every account in `~/.config/email/config.json`. A login name does not count, even one shaped like an address. With no `to`, the mail goes to the sending account's From address, and with no `account` it goes through the config's `defaultAccount`. It refuses, with nothing sent, any other recipient, a display name or a list, any cc or bcc, a field it does not know, and a line break in a subject or address. The body travels as base64, so it cannot add a header. The list comes from the config alone, so no request can widen it.

### DMARC reports

DMARC aggregate reports (RFC 7489) can become one weekly line on the Desk instead of mail. A mail rule with the action "Keep for the digest" holds the report mails; Cortex then runs the command set as `mc.desk.mail.dmarc.command` once for each held mail whose subject starts with `Report Domain:`, without a shell, and writes `{ "action": "dmarc", "account", "messageId" }` (`DeskDmarcRequest`) to its stdin.

On success the command exits 0 and prints a `DeskDmarcReport`: `{ "id", "org", "reportId", "begin", "end", "policyDomain", "domains": [...], "message" }`. Each entry of `domains` is one header-from domain with `messages`, `spf` and `dkim` (`{ pass, fail }`, the verdicts DMARC evaluated), `dmarcFail` (both failed), `disposition` (`{ none, quarantine, reject }`) and at most five `failing` sources (`{ ip, count, spfFail, dkimFail, dmarcFail }`), most failing first. A report the command will not read exits 3 with one sentence on stderr; Cortex records the reason and does not ask again. Any other exit is a failure Cortex retries on a later pass.

`desk-mail-dmarc [--config <path>] [--mailbox INBOX]` uses the supplied mail account file, defaulting to `~/.config/email/config.json`. It opens the mailbox read-only and fetches parts with `BODY.PEEK`, so the mail stays unread. It reads the one attachment that is zip, gzip or XML and refuses (exit 3), reading nothing further:

- a Message-ID that matches more than one INBOX message, a mail with no such attachment, or one with more than one;
- an attachment over 1 MiB, or one that unpacks to more than 8 MiB (a zip bomb stops at the cap), a zip with more than one file, an encrypted zip, or a zip whose file is not the size it declares;
- XML with a DOCTYPE or entity declaration, XML that is not well-formed, a root other than `<feedback>`, a record without a count, or more than 20,000 records.

Nothing in the report is executed or rendered: the command reads elements and text only.

```yaml
mc:
  desk:
    mail:
      dmarc:
        command: [/path/to/cortex-desk-adapters/bin/desk-mail-dmarc.ts]
        domains: [example.org]
        failOn: dmarc
        after: archive
```

`domains` are the domains you own (subdomains count); reports about other domains are counted but never raise a card. `failOn: dmarc` (the default) raises a failure card when mail as your domain failed both SPF and DKIM, so failed DMARC; `spf-or-dkim` raises one when either failed, which also flags forwarded mail that DMARC passed. After reading, Cortex moves the report through the move contract to Archive, or to Trash with `after: trash`.

## Mail classifier

Cortex can sort unread mail with a command set as `mc.desk.mail.classifier.command`. It runs the command without a shell once per unclassified unread mail, writes one JSON object to its stdin and kills it after `timeoutSeconds`:

`{ "mail": { "id", "from": { "name"?, "address" }, "subject", "firstParagraph", "receivedAt", "account"? }, "meetings": [{ "key", "title", "start" }], "vips": [...], "unimportant": [...], "corrections": [{ "kind", "source", "mode", "label" }], "messages": [{ "role": "system", "content" }, { "role": "user", "content" }] }`

The command prints one answer: `{ "category": "action" | "reply" | "meeting" | "fyi" | "bulk", "commitment"?: "request" | "invitation" | "none" | "unknown", "meetingKey"?, "reason", "summary"?, "suggestedAction"?, "predictedAction"?, "suspicious"?, "deadline"?, "evidence"? }`. `commitment` is independent of ranking: a request asks the person to take on a new task or responsibility; an invitation asks them to participate. An expected reply or an update to an existing meeting alone is not a new commitment. Missing or unknown commitment evidence does not show the Yes-filter. `meetingKey` must be one of the request's keys; `reason` is at most 200 characters, `summary` at most 600; `suggestedAction` is `reply`, `archive`, `link-meeting`, `task` or `none`; `evidence` holds at most 5 `{ "kind": "mail" | "event" | "note", "ref", "title" }`. Any other answer, or a non-zero exit, makes the Desk sort that mail by its own rules and try again later. A key configured as `apiKeyFile` or `apiKeyEnv` reaches the command as `DESK_CLASSIFIER_KEY` in its environment.

`desk-classify-mail` is that command. It hosts the Pulse flow [`personal/flows/desk-mail-triage.yaml`](personal/flows/desk-mail-triage.yaml) on one OpenAI-compatible model:

Cortex sorts known unimportant senders as bulk before it calls the command. The command requires `messages` and reports a missing field before starting research. Both messages are forwarded unchanged, with tool-use guidance in a separate system message. Pulse exposes `A_MAIL_SEARCH`, `A_MAIL_READ`, `A_CALENDAR_EVENTS` and `A_NOTES_SEARCH` for up to 6 rounds within 60 s, and `A_DESK_TRIAGE_CHECK` validates the answer against the Desk SDK and request's meeting keys.

```sh
desk-classify-mail --flow <path>/personal/flows/desk-mail-triage.yaml --base-url <url up to /v1> --model <name> \
  [--key-env DESK_CLASSIFIER_KEY] [--ca-file <pem>] [--actions-dir <dir>]... [--mail-accounts work,personal] [--state-dir <dir>] [--timeout-ms <1000..300000>]
```

- The key comes from the env var `--key-env` names, never from argv. `--ca-file` trusts a private CA for the gateway.
- The read actions are looked up in `--actions-dir`, by default `~/.config/metafactory/arc/actions`, where arc installs pulse-actions. Their backends and env vars (`PULSE_MAIL_CLI`, `PULSE_CALENDAR_CLI`, `PULSE_NOTES_CLI`, `PULSE_CALENDAR_SOURCES`) are documented there. Mail tools refuse every account until `PULSE_MAIL_ACCOUNTS` is set; `--mail-accounts` sets it.
- Research transcripts go to `<state-dir>/desk-classify-mail/transcripts` (0700; default state dir `$XDG_STATE_HOME/cortex-desk-adapters`, else `~/.local/state/cortex-desk-adapters`), never to stdout. On success, one stderr line reports the category, time, tool rounds and tool calls.
- An unreachable gateway, a research step that times out, or an invalid answer exits non-zero with one stderr line. The default model timeout is 60 seconds and the command deadline is 63 seconds. `--timeout-ms` accepts an integer from 1000 to 300000; the command deadline is that budget plus 3000 ms. The flow also has its own total research deadline.

```yaml
mc:
  desk:
    mail:
      classifier:
        command: [/path/to/cortex-desk-adapters/personal/bin/desk-classify-mail.ts, --flow, /path/to/cortex-desk-adapters/personal/flows/desk-mail-triage.yaml,
                  --base-url, https://gateway.example/v1, --model, coder, --mail-accounts, work]
        apiKeyFile: ~/.config/gateway/key
        timeoutSeconds: 75
        maxPerPass: 10
```

For the Mini, use `personal/flows/desk-mail-triage-mini.yaml` with `--timeout-ms 150000` and Cortex `timeoutSeconds: 180`. This profile changes only the research deadline to 150 seconds. The CLI ends within 153 seconds, with 3 seconds beyond the research ceiling; Cortex allows another 27 seconds. This requires a Cortex version that accepts a 180-second classifier timeout. Tools, rounds, prompts and answer validation match the default flow. Start with `maxPerPass: 1` while qualifying a shared local model, and check other model clients before increasing the batch. Historical search results can contain stale UID/mailbox references after mail moves or deletion; a longer deadline does not repair that index.

## Signing in to Tana's MCP server

Reading Tana needs its hosted MCP server (`https://app.tana.inc/mcp`), not the Input API token `desk-note-tana` uses. Sign in once on the host that runs Cortex, in the principal's logged-in session:

```sh
personal/bin/desk-tana-login.ts
```

It finds the authorization server through the MCP server's protected-resource metadata, registers a public client through dynamic client registration, and opens the browser at the authorization page with an S256 PKCE challenge and a random `state`. The answer comes back to `http://127.0.0.1:<random port>/callback`; a `state` that does not match, or an answer after 5 minutes, fails the login and stores nothing. It stores the client id, the token endpoint and the refresh token as one item in the macOS Keychain (service `cortex-desk-adapters.tana`, through `Bun.secrets`, so the token never appears in argv) and prints only `Signed in to Tana.`.

Commands that read Tana get an access token from `accessToken` in [`personal/src/tana-oauth.ts`](personal/src/tana-oauth.ts). It returns the cached access token while that has more than a minute left; the token and its expiry sit in the same Keychain item, never in a file. Otherwise it refreshes. The refresh token rotates, so the refresh and the store of the new tokens run under a lock directory at `$XDG_STATE_HOME/cortex-desk-adapters/tana-oauth.lock` (broken after 60 s), every request to Tana ends after 15 s, and the new tokens are stored before the call returns. A holder only removes the lock it created. When Tana refuses the refresh (`invalid_grant`) the command exits 1 with `Tana sign-in expired. Run desk-tana-login on this host.`

The Keychain item is readable only from a process in the principal's logged-in session, so Cortex must run as a LaunchAgent (`~/Library/LaunchAgents`), not a LaunchDaemon. Without Keychain access the command fails with a message that names the Keychain.

## Tana todos

`desk-tana-todos --tag <tagId> [--workspace <workspaceId>]` is a source that prints every open `#todo` in Tana as a `todo` item. Every complete reading declares `"capabilities": ["attention"]` and omits `events`, so the Desk skips this source when checking calendar coverage even when no todos are open. `--tag` is the id of the todo supertag (Tana shows it in the tag's settings; `list_tags` on the MCP server lists it); nodes with a tag that extends it count too. `--workspace` limits the search to one workspace; without it the MCP server searches its default workspace. It signs in with the stored `desk-tana-login` sign-in and asks the hosted MCP server for:

- whether any node in the searched workspace carries the tag, so a wrong `--tag` or `--workspace` fails instead of printing an empty list that would clear Balance;
- every node with the tag that is not done and not a template, in one `search_nodes` call of up to 1000 nodes. The server has no next page, so an answer of 1000 nodes fails the run as possibly incomplete;
- the open todos that have a `Due date`, and for each of those its outline (`read_node` with raw dates), from which the due date is read as a local calendar date. A set due date it cannot read leaves the todo without one and is counted in a stderr line.

The three searches run at once. The MCP client is in [`personal/src/tana-mcp.ts`](personal/src/tana-mcp.ts).

A supertag definition, a node in the trash and a node with an empty title are not printed; the empty titles are counted in one stderr line. The `url` is `https://app.tana.inc/?nodeid=<id>`, the `note` the node's description (at most 4000 characters), the `title` at most 500 characters, and `createdAt` the node's creation time. When the sign-in is missing or expired, a request fails or times out (15 s), or an answer cannot be read, it prints nothing on stdout, writes one line to stderr and exits 1, so Cortex keeps the rows it has.

```yaml
mc:
  desk:
    sources:
      - id: tana-todos
        command: [/path/to/cortex-desk-adapters/personal/bin/desk-tana-todos.ts, --tag, <todo tag id>]
        area: personal
        group: From Tana
        everySeconds: 900
        timeoutSeconds: 60
```

Cortex needs `area` to keep the todos as Balance rows.

`desk-tana-todo-check` is the source's `complete` command: when a Tana row is done in Balance, Cortex runs it with `{ "action": "check", "source", "id", "requestId" }` on stdin (`SourceCheckRequest` in the desk SDK). It reads the node (`read_node`, the node only) and, unless it is already done, marks it done with `edit_node` (`done: true`, the request id as Tana's idempotency key), which leaves an already done node's completion time alone. It exits 0 when the node is done. A request id it finished in the last 30 days is in its ledger at `$XDG_STATE_HOME/cortex-desk-adapters/tana-checks.json` (default `~/.local/state/...`), beside `desk-note-tana`'s, so Cortex's retry with the same request id exits 0 without asking Tana again. A node Tana no longer has exits 0 with one stderr line, as there is nothing left to check off. Another action, a missing `id` or input that is not JSON exits 1 with one stderr line before Tana is called; a missing or expired sign-in, a refused or failed request, or a timeout (15 s) exits 1 with one stderr line, and Cortex keeps the row done and runs the command again later. It never unchecks a node or writes any other field.

```yaml
      - id: tana-todos
        command: [/path/to/cortex-desk-adapters/personal/bin/desk-tana-todos.ts, --tag, <todo tag id>]
        complete: [/path/to/cortex-desk-adapters/personal/bin/desk-tana-todo-check.ts]
```

The `complete` entry needs Cortex with the source check (cortex#3879).

## Develop

```sh
bun install
bun test
bunx tsc --noEmit
```

## On-demand IMAP reply details

Adapter v0.6.0 provides `desk-mail-detail` for Cortex v6.69.0 or newer
(Desk API 2.21.0, Desk SDK 1.26.0). Set it as a mail action alongside your
existing sources and actions. For the personal `desk-mail` source, the
command reads the same account configuration as the `email` CLI. Pass
`--account` once per account allowed to serve detail.

```yaml
mc:
  desk:
    mail:
      actions:
        detail: [/path/to/cortex-desk-adapters/bin/desk-mail-detail.ts, --account, work, --account, personal]
```

For portable `desk-imap`, pass the same `--account` and `--config` as the
source. For a source configured directly, pass the source's `--host`,
`--user`, optional `--port`, `--starttls`, and `--password-env`, with one
explicit `--account` matching the account label in the source (default
`mail`). Pass `--mailbox` for a custom portable source folder. The command
also searches that account's Inbox, Archive and Sent folders.

The reader checks the full Message-ID before downloading any text and
withholds ambiguous matches. It opens folders read-only and uses
`BODY.PEEK`. It returns plain text, preserves paragraphs, and separates
a clear trailing plain-text quote. HTML is converted to visible text
locally, with uncertain quotes inline. Selected text parts share a
256 KiB decoded UTF-8 byte budget and a 50-part download limit; clipping or skipping a selected part is explicit
in `truncated`. No remote HTML resources are fetched. List sources keep their existing preview limits.

Run the synthetic command tests with `bun test test/mail-detail.test.ts test/mail-detail-command.test.ts`.
The fixture preload at `test/fixtures/imap-detail.ts` can drive both
`desk-imap` and `desk-mail-detail` with account `fixture`, host
`fixture.example.test`, user `fixture@example.test`, and
`DESK_IMAP_PASSWORD=fixture-only` without contacting a mail server.
