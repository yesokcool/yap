import Foundation
import Testing
@testable import YapCore

/// An edit whose answer never came (PROTOCOL.md › `edit`): it goes again after
/// a reconnect, and never over a newer one.
@Suite("Edits without an answer")
struct EditLineTests {
    private func frame(_ message: ClientMessage?) throws -> [String: AnyHashable]? {
        try message.map { try JSONSerialization.jsonObject(with: Data($0.frame().utf8)) as! [String: AnyHashable] }
    }

    private func edit(_ body: String, was: Int) -> [String: AnyHashable] {
        ["t": "edit", "id": "m", "body": body, "was": was]
    }

    @Test func anEditGoesAgainUntilItsAnswered() throws {
        var line = EditLine()
        #expect(try frame(line.wrote("m", body: "two", was: nil)) == edit("two", was: 0))
        #expect(try line.again.map { try frame($0) } == [edit("two", was: 0)])
        // The history still has the old text, or someone else's message says the same.
        #expect(line.said("m", body: "one", editedAt: nil) == nil)
        #expect(line.said("other", body: "two", editedAt: 5) == nil)
        #expect(line.waits("m"))
        // It had arrived after all.
        #expect(line.said("m", body: "two", editedAt: 8) == nil)
        #expect(!line.waits("m"))
        #expect(line.again.isEmpty)
    }

    @Test func theNextEditOfAMessageWaitsForTheOneBeforeIt() throws {
        var line = EditLine()
        _ = line.wrote("m", body: "two", was: 5)
        #expect(line.wrote("m", body: "three", was: 5) == nil, "one at a time")
        #expect(try line.again.map { try frame($0) } == [edit("two", was: 5)])
        #expect(try frame(line.said("m", body: "two", editedAt: 8)) == edit("three", was: 8))
        #expect(line.said("m", body: "three", editedAt: 9) == nil)
        #expect(line.again.isEmpty)
    }

    @Test func aRefusedEditIsLetGo() {
        var line = EditLine()
        _ = line.wrote("m", body: "two", was: nil)
        _ = line.wrote("n", body: "x", was: nil)
        line.dropped("m")
        #expect(!line.waits("m"))
        #expect(line.waits("n"))
        // An older server doesn't say which.
        line.dropped(nil)
        #expect(line.again.isEmpty)
    }

    /// What goes out ends where the server ends it (its `\s`): otherwise an edit never comes back
    /// the way it went, and the next ones of that message wait for it forever.
    @Test @MainActor func aTextEndsWhereTheServerEndsIt() {
        let client = YapClient(credentials: MemoryCredentialStore(endpoint: ServerEndpoint(baseURL: URL(string: "https://chat.example.com")!, key: "k"), token: "t"), client: "test")
        #expect(client.outgoing("pasted\u{FEFF}") == "pasted")
        #expect(client.outgoing("pasted \u{FEFF}\n\u{A0}\u{FEFF}\r\n") == "pasted")
        #expect(client.outgoing("\u{FEFF}").isEmpty)
        // A space can be one character with what's before it (Arabic number sign).
        #expect(client.outgoing("a\u{600} ").unicodeScalars.elementsEqual("a\u{600}".unicodeScalars))
        // Only the end, and nothing you can see.
        #expect(client.outgoing("  a \u{FEFF}b") == "  a \u{FEFF}b")
        #expect(client.outgoing("ok ❤️ 👩‍👩‍👧 ") == "ok ❤️ 👩‍👩‍👧")
    }

    @Test func anErrorSaysWhichEditItsAbout() throws {
        guard case let .error(code, _, re, id) = try ServerMessage.decode(#"{"t":"error","code":"edited","message":"Changed.","re":"edit","id":"m"}"#) else {
            Issue.record("not an error")
            return
        }
        #expect(code == "edited" && re == "edit" && id == "m")
    }
}
