import Foundation

@main
struct TestWindow {
  static func main() throws {
    let from = "2026-11-03T10:00:00.123Z"
    let to = "2026-11-03T11:00:00.456Z"
    let start = ISO8601DateFormatter().date(from: "2026-11-03T10:00:00Z")!
    let ordinary = try CalendarWindow(environment: [:], days: 5, now: start)
    precondition(ordinary.start == Calendar.current.startOfDay(for: start))
    precondition(ordinary.end == Calendar.current.date(byAdding: .day, value: 5, to: ordinary.start))
    let window = try CalendarWindow(environment: ["DESK_CALENDAR_FROM": from, "DESK_CALENDAR_TO": to], days: 5, now: start)
    precondition(window.formatter.string(from: window.start) == from)
    precondition(window.formatter.string(from: window.end) == to)
    precondition(window.occurrenceKey(window.start) == ordinary.occurrenceKey(window.start))
    precondition(window.occurrenceKey(window.start) == "2026-11-03T10:00:00Z")
    precondition(window.canRepresent(window.start))
    precondition(!window.canRepresent(window.start.addingTimeInterval(0.0001)))
    precondition(window.overlaps(start, window.end.addingTimeInterval(1)))
    precondition(!window.overlaps(start, window.start))
    precondition(!window.overlaps(window.end, window.end.addingTimeInterval(1)))
    for env in [["DESK_CALENDAR_TO": to], ["DESK_CALENDAR_FROM": from],
                ["DESK_CALENDAR_FROM": to, "DESK_CALENDAR_TO": from],
                ["DESK_CALENDAR_FROM": from, "DESK_CALENDAR_TO": from],
                ["DESK_CALENDAR_FROM": "2026-02-30T10:00:00.000Z", "DESK_CALENDAR_TO": to],
                ["DESK_CALENDAR_FROM": "2026-01-01T10:00:00.000Z", "DESK_CALENDAR_TO": to]] {
      precondition((try? CalendarWindow(environment: env, days: 5, now: start)) == nil)
    }
  }
}
