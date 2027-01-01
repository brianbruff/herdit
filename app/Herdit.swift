// The Mac app: one window that shows the dashboard and runs its server inside the app.
import SwiftUI
import WebKit

private let page = NSColor(red: 0.039, green: 0.051, blue: 0.082, alpha: 1)

@main
struct HerditApp: App {
    var body: some Scene {
        Window("herdit", id: "main") {
            Dashboard().frame(minWidth: 900, minHeight: 600).preferredColorScheme(.dark)
                .toolbarBackground(Color(page), for: .windowToolbar) // one colour from the title bar down
                .toolbarBackground(.visible, for: .windowToolbar)
        }
        .defaultSize(width: 1280, height: 800)
    }
}

struct Dashboard: NSViewRepresentable {
    func makeCoordinator() -> Server { Server() }
    func makeNSView(context: Context) -> WKWebView { context.coordinator.start() }
    func updateNSView(_ view: WKWebView, context: Context) {}
}

@MainActor
final class Server: NSObject, WKNavigationDelegate, WKUIDelegate {
    private let web = WKWebView()
    private let process = Process()
    private let output = Pipe()
    private let alive = Pipe() // the server quits when this closes, even if the app crashes
    private var log = ""
    private var home: URL?

    func start() -> WKWebView {
        web.navigationDelegate = self
        web.uiDelegate = self
        web.underPageBackgroundColor = page

        // shortcut: apps opened from the Dock do not get your shell's PATH, so look in the usual places.
        // Add a folder here if node, herdr or gh lives somewhere else.
        let user = FileManager.default.homeDirectoryForCurrentUser.path
        var env = ProcessInfo.processInfo.environment
        env["PATH"] = "\(user)/.local/bin:\(user)/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
        env["HERDIT_APP"] = "1"
        process.environment = env
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = ["node", Bundle.main.resourcePath! + "/server.mjs"]
        process.standardInput = alive
        process.standardOutput = output
        process.standardError = output
        output.fileHandleForReading.readabilityHandler = { handle in
            let text = String(decoding: handle.availableData, as: UTF8.self)
            if text.isEmpty { handle.readabilityHandler = nil } // end of output
            Task { @MainActor in self.read(text) }
        }
        process.terminationHandler = { _ in
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(200)) // let the last output arrive
                self.fail()
            }
        }
        do { try process.run() } catch { log = error.localizedDescription; fail() }
        return web
    }

    private func read(_ text: String) {
        log = String((log + text).suffix(4000))
        guard home == nil, let line = log.split(separator: "\n").first(where: { $0.hasPrefix("http://localhost:") }) else { return }
        home = URL(string: String(line))
        web.load(URLRequest(url: home!))
    }

    private func fail() {
        home = nil
        let text = log.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
        web.loadHTMLString("""
            <body style="background:#0A0D15;color:#F4F6FA;font:14px Helvetica Neue;padding:40px">
            <h1 style="font-size:20px">herdit stopped</h1><p>It needs Node 20 or newer. Fix the problem below, then open the app again.</p>
            <pre style="color:#FF5A3C;white-space:pre-wrap">\(text)</pre>
            """, baseURL: nil)
    }

    // Stay on the dashboard. Nothing else may load in this window.
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        let url = action.request.url
        return url?.absoluteString == "about:blank" || (home != nil && url?.host == home?.host && url?.port == home?.port) ? .allow : .cancel
    }

    // Pull request links open in the default browser.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url, url.scheme == "https" { NSWorkspace.shared.open(url) }
        return nil
    }
}
