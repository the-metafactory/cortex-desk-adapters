# cortex-desk-adapters v0.3.0

## New command

- `desk-claude-json` lets a Claude Code login serve the Desk model slots (#72). It reads Cortex's `{ sourcePolicy, messages }` on stdin, runs `claude -p` with tools off and prints the JSON answer. It refuses a request whose `sourcePolicy` is not `cloud`. It exits non-zero with one stderr line when Claude Code is missing or its answer is not a JSON object.

## `desk-parse` on an OpenAI-compatible endpoint

- `desk-parse --base-url URL --model NAME [--key-env VAR]` parses through `<base-url>/chat/completions` instead of running `claude`, with no temperature, and prints the same parse shape (#73). `--key-env` sends that variable's value as a bearer token, and bearer tokens need HTTPS except on loopback. An HTTP error or an unusable answer exits non-zero, so Cortex falls back to rules-only parsing. Without `--base-url`, `desk-parse` runs `claude` as before.

## Mail triage uses Cortex's prompt

- `desk-classify-mail` classifies with the `messages` Cortex sends and no longer carries its own triage prompt, category lists or unimportant-sender rule (#69). A request without `messages` fails before any model call.
- Cortex sorts known unimportant senders as bulk before it calls the command, so the flow's `A_DESK_TRIAGE_PREPARE` step is gone.

## Cortex version

- `@the-metafactory/cortex` is pinned to v6.36.1, the first tag whose `desk-sdk` carries the mail-triage constants. `desk-classify-mail` needs a Cortex whose classifier request carries `messages`.
