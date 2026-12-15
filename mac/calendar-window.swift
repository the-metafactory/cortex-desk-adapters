import Foundation

struct CalendarWindow {
  enum Invalid: Error { case bounds }

  let start: Date
  let end: Date
  let formatter = ISO8601DateFormatter()
  private let idFormatter = ISO8601DateFormatter()
  let targeted: Bool

  init(environment: [String: String], days: Int, now: Date = Date()) throws {
    let from = environment["DESK_CALENDAR_FROM"]
    let to = environment["DESK_CALENDAR_TO"]
    targeted = from != nil || to != nil
    if targeted {
      formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
      guard let from, let to, from.count == 24, to.count == 24,
            let lower = formatter.date(from: from), let upper = formatter.date(from: to),
            formatter.string(from: lower) == from, formatter.string(from: upper) == to,
            lower < upper, upper.timeIntervalSince(lower) <= 60 * 86400 else { throw Invalid.bounds }
      start = lower
      end = upper
    } else {
      let lower = Calendar.current.startOfDay(for: now)
      guard let upper = Calendar.current.date(byAdding: .day, value: days, to: lower) else { throw Invalid.bounds }
      start = lower
      end = upper
    }
  }

  func occurrenceKey(_ date: Date) -> String { idFormatter.string(from: date) }

  func canRepresent(_ date: Date) -> Bool {
    formatter.date(from: formatter.string(from: date)) == date
  }

  func overlaps(_ lower: Date, _ upper: Date) -> Bool {
    lower < end && upper > start
  }
}
