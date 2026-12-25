import Foundation

nonisolated struct SeriesPresentation {
    let id: String
    let payload: DataPayload
    let transform: String
    let latest: DataPayload.Point
    let unit: String
    let observations: [DataPayload.Point]?

    init?(route: DataRoute, payload: DataPayload, observations: [DataPayload.Point]? = nil) {
        guard route.path.hasPrefix("series/"), route.path != "series/search", let chart = payload.chart, let latest = observations?.last ?? chart.points.last else { return nil }
        id = String(route.path.dropFirst(7))
        self.payload = payload
        self.latest = latest
        self.observations = observations
        transform = payload.note?.contains("Transform: yoy") == true ? "yoy" : payload.note?.contains("Transform: diff") == true ? "diff" : "level"
        unit = transform == "yoy" ? "%" : chart.unit ?? ""
    }

    var title: String {
        if id == "PAYEMS", transform == "diff" { return "US jobs added or lost" }
        return payload.title.replacingOccurrences(of: " (\(id))", with: "")
    }
    var chartLabel: String { id == "PAYEMS" && transform == "diff" ? "Monthly jobs change" : transform == "yoy" ? "YoY %" : transform == "diff" ? "Period change" : title }
    var unitLabel: String {
        if id == "PAYEMS" || id == "JTSJOL", transform != "yoy" { return "Jobs (thousands)" }
        if unit == "%" || unit.contains("%") { return transform == "yoy" ? "YoY %" : "Percent" }
        if unit == "pp" { return "pp" }
        if unit == "$M" { return "USD millions" }
        return unit
    }
    var monthly: Bool {
        Self.isMonthly(id)
    }
    static func isMonthly(_ id: String) -> Bool {
        ["PAYEMS", "UNRATE", "JTSJOL", "CES0500000003", "CPIAUCSL", "CPIAUCNS", "CPILFESL", "CPILFENS", "PCEPILFE", "RSAFS", "PCE", "INDPRO", "UMCSENT", "M2SL", "WPU101", "PPIACO", "HOUST", "PERMIT"].contains(id) || id.hasPrefix("IRLTLT")
    }
    func period(_ text: String) -> String {
        guard let date = DataFormat.date(text) else { return DataFormat.day(text) }
        if ["GDP", "GDPC1", "A191RL1Q225SBEA"].contains(id) {
            let calendar = Calendar(identifier: .gregorian)
            return "Q\((calendar.component(.month, from: date) - 1) / 3 + 1) \(calendar.component(.year, from: date))"
        }
        return date.formatted(monthly ? .dateTime.month(.wide).year() : .dateTime.month(.abbreviated).day().year())
    }
    func value(_ number: Double, difference: Bool = false) -> String {
        if id == "PAYEMS" || id == "JTSJOL", transform != "yoy" {
            return "\((number * 1000).formatted(.number.precision(.fractionLength(0)))) jobs"
        }
        if unit.contains("%") || unit == "pp" {
            let places = id == "UNRATE" || transform == "yoy" ? 1 : 2
            return number.formatted(.number.precision(.fractionLength(places))) + (difference ? " pp" : unit == "pp" ? " pp" : "%")
        }
        if unit == "$M" { return (number * 1_000_000).formatted(.currency(code: "USD").notation(.compactName).precision(.fractionLength(0...2))) }
        let formatted = number.formatted(.number.precision(.fractionLength(0...2)))
        return formatted + (unit.isEmpty ? "" : " \(unit)")
    }
    var headline: String {
        if id == "PAYEMS", transform == "diff" {
            return latest.value == 0 ? "Payroll employment was unchanged in \(period(latest.x))." : "Employers \(latest.value > 0 ? "added" : "shed") \(value(abs(latest.value))) in \(period(latest.x))."
        }
        if transform == "yoy" { return "\(title) \(latest.value >= 0 ? "rose" : "fell") \(value(abs(latest.value))) from a year earlier." }
        return "\(title) was \(value(latest.value)) in the latest reading."
    }
    var comparisons: [(label: String, value: Double, date: String)] {
        if let observations, let date = DataFormat.date(latest.x) {
            var result: [(String, Double, String)] = []
            if observations.count > 1 {
                let previous = observations[observations.count - 2]
                result.append(("Previous reading", previous.value, previous.x))
            }
            if let target = Calendar(identifier: .gregorian).date(byAdding: .year, value: -1, to: date) {
                let key = target.formatted(.iso8601.year().month().day().dateSeparator(.dash))
                if let prior = observations.last(where: { $0.x <= key }), prior.x != result.first?.2 {
                    result.append(("One year earlier", prior.value, prior.x))
                }
            }
            return result
        }
        var dates: Set<String> = [latest.x]
        return payload.sections.flatMap(\.rows).compactMap { row in
            guard let date = row.date, dates.insert(date).inserted, let number = Self.number(row.value) else { return nil }
            return (row.label == "Prior observation" ? "Previous reading" : row.label, number, date)
        }
    }
    var comparisonText: String? {
        guard let prior = comparisons.first else { return nil }
        let delta = latest.value - prior.value
        if id == "PAYEMS", transform == "diff" {
            return "\(value(abs(prior.value))) were \(prior.value >= 0 ? "added" : "lost") in \(period(prior.date)). \(delta == 0 ? "The monthly change was the same." : "That is \(value(abs(delta))) \(delta < 0 ? "fewer" : "more") than the previous month.")"
        }
        return "\(delta == 0 ? "Unchanged" : "\(value(abs(delta), difference: true)) \(delta > 0 ? "higher" : "lower")") than \(value(prior.value)) in \(period(prior.date))."
    }
    static func number(_ text: String) -> Double? {
        let normalized = text.replacingOccurrences(of: ",", with: "").replacingOccurrences(of: "−", with: "-")
        guard let match = normalized.firstMatch(of: /^[-+]?\d+(?:\.\d+)?/) else { return nil }
        return Double(match.0)
    }
}
