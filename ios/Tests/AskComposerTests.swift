import Foundation
import Testing
@testable import Newswire

@MainActor struct AskComposerTests {
    @Test func reopeningUsesFreshSuggestionsAndFallsBackForExpiredOrInvalidSets() throws {
        struct Saved: Encodable {
            let questions: [String]
            let date: Date
        }
        let defaults = UserDefaults.standard
        let key = "ask.suggestions.v1"
        let previous = defaults.object(forKey: key)
        defer { defaults.set(previous, forKey: key) }
        let fresh = ["What changed?", "Which sector led?", "How did bonds move?", "Who reports next?"]
        for (questions, date, expected) in [
            (fresh, Date.now, fresh),
            (fresh, Date.now.addingTimeInterval(-5 * 3600), AskSuggestions.fallback),
            (Array(fresh.prefix(3)), Date.now, AskSuggestions.fallback),
            (["A?", "B?", "C?", "c?"], Date.now, AskSuggestions.fallback),
            (["A?", "B?", "C?", ""], Date.now, AskSuggestions.fallback),
            (["A?", "B?", "C?", String(repeating: "x", count: 91)], Date.now, AskSuggestions.fallback),
        ] {
            defaults.set(try JSONEncoder().encode(Saved(questions: questions, date: date)), forKey: key)
            #expect(AskSuggestions().questions == expected)
        }
    }
}
