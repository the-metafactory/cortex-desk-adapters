import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "bun:test";
import { exchangeDays, requestedWindow, fromRawExchange } from "../src/calendar-availability";

const from = "2026-11-03T10:00:00.000Z";
const to = "2026-11-03T11:00:00.000Z";
const window = { from, to };
const before = "2026-11-03T09:00:00.000Z";
const after = "2026-11-03T12:00:00.000Z";
const event = (id: string, start: string, end: string) => ({
  id, start, end, allDay: false, title: "", legacyFreeBusyStatus: "Busy", propertiesLoaded: true,
});
const report = {
  version: 1, from: before, to: after, calendar: { id: "folder", name: "Calendar" },
  complete: true, moreAvailable: false, problems: [],
  events: [event("left", before, from), event("right", to, after), event("span", before, after), event("exact", from, to)],
};

it("accepts only paired, canonical increasing UTC bounds", () => {
  expect(requestedWindow({})).toBeUndefined();
  expect(requestedWindow({ DESK_CALENDAR_FROM: from, DESK_CALENDAR_TO: to })).toEqual(window);
  for (const [start, end] of [[from], [undefined, to], ["", to], [to, from], [from, from],
    [from.replace(".000", ""), to], [from.replace("Z", "+00:00"), to], ["2026-02-30T10:00:00.000Z", to]]) {
    expect(() => requestedWindow({ DESK_CALENDAR_FROM: start, DESK_CALENDAR_TO: end })).toThrow();
  }
});

it("requests the minimum whole local days, even at DST and the provider limit", () => {
  const now = new Date(2026, 9, 6, 12);
  const through = (days: number, ms = 0) => exchangeDays({
    from: now.toISOString(), to: new Date(2026, 9, 6 + days, 0, 0, 0, ms).toISOString(),
  }, now);
  expect(through(1)).toBe(1);
  expect(through(28)).toBe(28);
  expect(through(28, 1)).toBe(29);
  expect(through(60)).toBe(60);
  expect(() => through(60, 1)).toThrow();
  expect(() => exchangeDays(window, new Date(2026, 10, 5))).toThrow();
});

it("narrows evidence and retains actual overlapping intervals and calendar identity", () => {
  expect(fromRawExchange(report).events).toHaveLength(4);
  const output = fromRawExchange(report, window);
  expect(output.events?.map(e => e.id)).toEqual(["span", "exact"]);
  expect(output.events?.[0]).toMatchObject({ start: before, end: after, calendarId: "folder" });
  expect(output.calendarCoverage).toMatchObject({ from, to, calendars: [{ id: "folder", name: "Exchange" }], status: "complete" });
});

it("never upgrades a short, truncated or incomplete report", () => {
  for (const bounds of [{ from: "2026-11-03T10:00:00.0001Z" }, { from: "2026-11-03T10:00:00.001Z" }, { to: "2026-11-03T10:59:59.999Z" }]) {
    expect(() => fromRawExchange({ ...report, events: [], ...bounds }, window)).toThrow();
  }
  expect(() => fromRawExchange({ ...report, events: [event("tail", before, "2026-11-03T10:00:00.0001Z")] }, window)).toThrow();
  for (const fields of [{ moreAvailable: true }, { moreAvailable: null }, { complete: false }, { problems: ["failed"] },
    { events: [{ ...event("outside", before, from), propertiesLoaded: false }] }]) {
    expect(fromRawExchange({ ...report, ...fields }, window).calendarCoverage?.status).toBe("partial");
  }
});

it("passes the ordinary or targeted lookahead to a fixture reader", () => {
  const directory = mkdtempSync(join(tmpdir(), "calendar-window-"));
  try {
    const reader = join(directory, "reader");
    writeFileSync(reader, '#!/bin/sh\ntest "$*" = "exchange availability-raw --next $EXPECTED" || exit 1\nprintf "%s" "$REPORT"\n', { mode: 0o700 });
    const run = (expected: number, env: Record<string, string>, data = report) => Bun.spawnSync({
      cmd: [process.execPath, join(import.meta.dir, "../bin/desk-calendar.ts"), "--exchange", "--availability", "--ical", reader],
      env: { TZ: "UTC", EXPECTED: String(expected), REPORT: JSON.stringify(data), ...env },
    });
    expect(run(5, {}).exitCode).toBe(0);
    const date = new Date();
    date.setUTCHours(0, 0, 0, 0);
    const day = (offset: number) => new Date(date.getTime() + offset * 86400000).toISOString();
    const bounds = { DESK_CALENDAR_FROM: day(27), DESK_CALENDAR_TO: day(28) };
    const response = run(28, bounds, { ...report, events: [], from: day(0), to: day(28) });
    expect(response.exitCode).toBe(0);
    expect(JSON.parse(response.stdout.toString()).calendarCoverage).toMatchObject({ from: day(27), to: day(28), status: "complete" });
    expect(run(5, { DESK_CALENDAR_TO: day(28) }).exitCode).not.toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("matches the provider's setDate end when Santiago skips midnight", () => {
  const probe = Bun.spawnSync({
    cmd: [process.execPath, "-e", `
      import { exchangeDays } from "./src/calendar-availability";
      const now = new Date("2026-09-06T15:00:00.000Z");
      const days = to => exchangeDays({ from: now.toISOString(), to }, now);
      console.log(days("2026-09-07T04:00:00.000Z"), days("2026-09-07T04:00:00.001Z"));
    `],
    cwd: join(import.meta.dir, ".."),
    env: { TZ: "America/Santiago" },
  });
  expect(probe.stdout.toString().trim()).toBe("1 2");
});
