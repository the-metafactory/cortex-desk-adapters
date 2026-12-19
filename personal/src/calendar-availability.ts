import { z } from "zod";
import type { DeskSourceEvent } from "../../src/cortex-contract";
import type { DeskSourceOutput } from "../../src/contract";

const instant = z.iso.datetime({ offset: true });
export const ExchangeAvailabilitySchema = z.object({
  version: z.literal(1),
  from: instant,
  to: instant,
  calendar: z.object({ id: z.string().min(1), name: z.string().min(1) }),
  complete: z.boolean().nullish(),
  moreAvailable: z.boolean().nullish(),
  problems: z.array(z.string()),
  events: z.array(z.object({ id: z.string().min(1), start: instant, end: instant, allDay: z.boolean(), title: z.string(), legacyFreeBusyStatus: z.string().min(1), propertiesLoaded: z.boolean() }).refine(event => Date.parse(event.end) > Date.parse(event.start), "event end must be after start")),
}).refine(report => Date.parse(report.to) > Date.parse(report.from), "query end must be after start");

type CalendarWindow = { from: string; to: string };

function canonical(value: string | undefined): value is string {
  return !!value && value.length === 24 && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

export function requestedWindow(env: Record<string, string | undefined>): CalendarWindow | undefined {
  const { DESK_CALENDAR_FROM: from, DESK_CALENDAR_TO: to } = env;
  if (from === undefined && to === undefined) return undefined;
  if (!canonical(from) || !canonical(to) || from >= to) throw new Error("Expected a paired, increasing UTC calendar interval.");
  return { from, to };
}

export function exchangeDays(window: CalendarWindow, now = new Date()): number {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  if (Date.parse(window.from) < start.getTime()) throw new Error("Exchange cannot read before today.");
  const target = Date.parse(window.to);
  for (let days = 1; days <= 60; days++) {
    const end = new Date(start);
    end.setDate(end.getDate() + days);
    if (end.getTime() >= target) return days;
  }
  throw new Error("Exchange cannot read beyond 60 calendar days.");
}

function subMillisecond(instant: string): boolean {
  return /\.\d{3}\d*[1-9]/.test(instant);
}

type ExchangeReport = z.infer<typeof ExchangeAvailabilitySchema>;

function exceedsPrecision(report: ExchangeReport): boolean {
  return subMillisecond(report.from) || subMillisecond(report.to) ||
    report.events.some(event => subMillisecond(event.start) || subMillisecond(event.end));
}

function withoutLowerEdge(report: ExchangeReport): ExchangeReport {
  const from = Date.parse(report.from);
  if (!report.events.some(event => Date.parse(event.end) === from)) return report;
  if (exceedsPrecision(report) || report.events.some(event => !event.propertiesLoaded)) return report;
  const candidate = { ...report, events: report.events.filter(event => Date.parse(event.end) !== from) };
  return coverageReasons(candidate).length ? report : candidate;
}

function selectWindowEvents(report: ExchangeReport, window: CalendarWindow) {
  if (exceedsPrecision(report)) {
    throw new Error("Exchange interval precision exceeds milliseconds.");
  }
  const from = Date.parse(window.from);
  const to = Date.parse(window.to);
  if (Date.parse(report.from) > from || Date.parse(report.to) < to) {
    throw new Error("Exchange did not cover the requested interval.");
  }
  return report.events.filter(event => Date.parse(event.start) < to && Date.parse(event.end) > from);
}

function coverageReasons(report: ExchangeReport): string[] {
  const reasons: string[] = [];
  if (report.moreAvailable !== false) reasons.push(report.moreAvailable ? "more-pages" : "missing-pagination");
  if (!report.complete) reasons.push(report.complete === false ? "incomplete" : "missing-complete");
  if (report.problems.length) reasons.push(`reader-problems=${report.problems.length}`);
  const dropped = report.problems.filter(problem => problem === "An appointment has no valid stable identity or actual interval.").length;
  if (dropped) reasons.push(`dropped=${dropped}`);
  const from = Date.parse(report.from);
  const to = Date.parse(report.to);
  let missing = 0;
  let outside = 0;
  for (const event of report.events) {
    if (!event.propertiesLoaded) missing++;
    if (!(Date.parse(event.start) < to && Date.parse(event.end) > from)) outside++;
  }
  const propertyFailures = report.problems.filter(problem => problem === "An appointment could not load its availability properties.").length;
  missing = Math.max(missing, propertyFailures);
  if (missing) reasons.push(`properties-missing=${missing}`);
  if (outside) reasons.push(`outside-window=${outside}`);
  return reasons;
}

export function fromRawExchange(input: unknown, window?: CalendarWindow): DeskSourceOutput {
  const report = withoutLowerEdge(ExchangeAvailabilitySchema.parse(input));
  const selected = window ? selectWindowEvents(report, window) : report.events;
  const events = selected.map((event): DeskSourceEvent => ({
    id: event.id,
    start: event.start,
    end: event.end,
    title: event.title || "(No Title)",
    allDay: event.allDay,
    calendar: "Exchange",
    calendarId: report.calendar.id,
    availability: {
      status: !event.propertiesLoaded ? "unknown" : event.legacyFreeBusyStatus === "Free" ? "free" : ["Busy", "OOF"].includes(event.legacyFreeBusyStatus) ? "busy" : "unknown",
      provenance: `EWS.Appointment.LegacyFreeBusyStatus.${event.legacyFreeBusyStatus}`,
    },
  }));
  const reasons = coverageReasons(report);
  return {
    capabilities: ["calendar"],
    events,
    calendarCoverage: {
      from: window?.from ?? report.from,
      to: window?.to ?? report.to,
      calendars: [{ id: report.calendar.id, name: "Exchange" }],
      status: reasons.length ? "partial" : "complete",
      provenance: ["EWS.CalendarView.MoreAvailable", ...reasons].join(" "),
    },
  };
}
