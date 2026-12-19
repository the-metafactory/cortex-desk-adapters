# Calendar availability source contract

Time first accepts proven gaps only from readers that declare `capabilities: ["calendar"]` and a complete `calendarCoverage` window. Attention-only sources declare `["attention"]`. Legacy output remains supported for display, but does not establish free time.

`calendarCoverage` contains ISO timestamps `from` and `to`, `calendars: [{id, name}]`, `status: "complete" | "partial"`, and a nonempty `provenance`. The window is half-open. Every event identifies its calendar with `calendarId` and the matching display `calendar` name. Empty complete results still list the queried calendars. Each event's optional `availability` contains `status: "busy" | "free" | "unknown"` and `provenance`. Blocking events require their actual start and end.

Cortex accounts for every configured source and uses the configured refresh interval for freshness. Missing, stale, failed, partial, malformed, or undeclared calendar evidence cannot prove a free gap. Calendar visibility is stored by stable identity; old label preferences remain supported. Display kind, title, all-day status, and a guessed duration never establish availability.

## Reader mappings

- `desk-calendar --exchange --availability --ical /path/to/versioned-reader` calls the additive `exchange availability-raw --next N` command. The reader reuses the existing Exchange client and account. It preserves the exact UTC CalendarView bounds, stable folder identity, actual intervals, and `MoreAvailable`. Only explicit `false` establishes completion. EWS `Free` maps to free; `Busy` and `OOF` map to busy. Tentative, NoData, WorkingElsewhere, absent properties, and unsupported values remain unknown. Failed property loads make coverage partial.
- `desk-ics` maps explicit RFC 5545 `TRANSPARENT` to free and `OPAQUE` to busy. Absent transparency remains unknown under the Desk's conservative contract. Tentative events remain unknown. Unsupported recurrence or availability-bearing components, including VFREEBUSY and VAVAILABILITY, make coverage partial.
- `desk-calendar-availability-v1` maps EventKit free, busy, and unavailable directly. Tentative and unsupported availability remain unknown. It reports real intervals and stable calendar identifiers. Its ordinary read and `--status` operations never request access.

The enum definitions are [Apple EKEventAvailability](https://developer.apple.com/documentation/eventkit/ekeventavailability) and [Microsoft LegacyFreeBusyStatus](https://learn.microsoft.com/en-us/exchange/client-developer/web-service-reference/legacyfreebusystatus). Unit cases qualify mappings; an installation also requires actual source readback and completion checks.

The raw Exchange report retains the provider folder display name. The Desk adapter deliberately keeps its existing `Exchange` display label so legacy visibility and colour preferences still apply. The stable provider folder ID identifies the calendar; the display label does not establish source authority. EventKit calendar names pass through directly, and stable IDs preserve settings across renames.

The raw Exchange reader uses the service's public `LoadPropertiesForItems` operation in batches of at most 50 appointments. This is a local request bound, not an asserted Exchange service limit or a scheduling policy. A failed batch, mismatched response count, failed item response, or unreadable required property makes the report partial. Missing all-day metadata is never represented as a timed event.

Exchange can return appointments ending exactly when the raw query starts. They have zero overlap. The adapter omits those rows only when all properties loaded, timestamps are precise to milliseconds, the reader confirmed completion with no problems and every other row overlaps. Earlier rows and rows starting at the upper bound still make coverage partial. This check precedes any narrowing to an invitation.

## Diagnose Exchange coverage

Read `calendarCoverage.provenance` from the normal refresh. Complete reports retain `EWS.CalendarView.MoreAvailable`. A partial report appends space-separated codes from the entire raw window, before any narrowing. The adapter previously reduced these checks to one boolean. Extending the horizon cannot recover missing evidence.

| Code | Evidence |
| --- | --- |
| `more-pages` or `missing-pagination` | EWS reported more results or did not confirm the final page. |
| `incomplete` or `missing-complete` | The reader denied or omitted completion. |
| `reader-problems=N` | Total reader problems, including any recognized below. |
| `dropped=N` | Reader v3 explicitly rejected rows for missing identity or invalid intervals. Cortex counts downstream validation drops separately. |
| `properties-missing=N` | Larger of failed event flags and v3 property failure reports, including failures that can omit all-day rows. |
| `outside-window=N` | Rows with no overlap with the raw half-open query interval. |

Counts can overlap. Only known fixed reader messages contribute to specific problem counts. Unrecognized messages still block coverage. No reader text enters diagnostics. A subsequent clean read needs an explicit complete report and final page to clear the codes.

## Install and roll back the separate native reader

Build with `mac/build-availability.sh /path/to/new-output-directory`. The build refuses an existing `desk-calendar-availability-v1`. Record the source revision, output SHA256, and code signature before installation. The original `desk-calendar-mac` stays unchanged.

Calendar access belongs to the reviewed executable. Run `--status` first. A new grant requires explicit approval and the separate `--request-access` operation. Update the configured source command only after access and readback qualification. Rollback restores the exact previous source command; it does not rebuild or re-sign either reader.

The new reader has no create, update, or delete operation. The installed `ical` and existing derived `exchange availability` command are unchanged.

## Invitation windows

For a single availability read, set both `DESK_CALENDAR_FROM` and `DESK_CALENDAR_TO` on the child command only. Use UTC `Date.toISOString()` timestamps with milliseconds, for example `2026-11-03T10:00:00.000Z` through `2026-11-03T11:00:00.000Z`. Leave both unset for ordinary reads, which still use `--days` (default 5). Missing, noncanonical, reversed or equal bounds fail the read.

The interval overrides the ordinary horizon. Events must start before the end and finish after the start. Results keep their real endpoints and calendar identities. Only the requested interval is reported as coverage. Keep these results separate from the ordinary refresh.

- The native availability reader queries EventKit with those exact bounds and the same included and excluded calendars. It limits interval length to 60 elapsed days and refuses to combine an interval with an access operation.
- `desk-calendar --exchange --availability` requests the smallest `--next` from 1 through 60 covering the end, counting calendar days from local midnight. Earlier starts and later ends are unsupported. A long lookahead can hit provider limits even for a short invitation. The adapter checks the returned bounds and completeness across the entire raw report before narrowing. Short reports fail and incomplete reports stay partial, even when the problem lies outside the invitation.

Deploy the wrapper and qualify a separate native build using the installation steps above before relying on targeted reads. Older readers may ignore the interval. A missing, short or partial response leaves availability unknown. No Exchange reader replacement is required for the version with local-midnight `availability-raw --next` support.

Run the native window checks without requesting access using `swiftc mac/calendar-window.swift mac/test-window.swift -o /tmp/desk-window-test && /tmp/desk-window-test`.
