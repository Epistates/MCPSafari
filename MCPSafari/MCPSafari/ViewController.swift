//
//  ViewController.swift
//  MCPSafari
//
//  Created by Nick Paterno on 3/23/26.
//

import Cocoa
import SafariServices
import WebKit

nonisolated let extensionBundleIdentifier = "com.epistates.MCPSafari.Extension"
nonisolated private let accessibilitySettingsURL = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
nonisolated private let documentationURL = URL(string: "https://github.com/Epistates/MCPSafari/blob/main/docs/setup.md")

/// Breaks the strong reference cycle between WKUserContentController and ViewController.
private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var target: (any WKScriptMessageHandler)?

    init(_ target: any WKScriptMessageHandler) {
        self.target = target
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

class ViewController: NSViewController, WKNavigationDelegate, WKScriptMessageHandler {

    @IBOutlet var webView: WKWebView!

    private var bundledPageURL: URL?
    private var hasConfiguredWindow = false

    override func viewDidLoad() {
        super.viewDidLoad()

        self.webView.navigationDelegate = self
        self.webView.underPageBackgroundColor = .windowBackgroundColor

        let controller = self.webView.configuration.userContentController
        controller.add(WeakScriptMessageHandler(self), name: "controller")
        controller.addScriptMessageHandler(SetupBridge(), contentWorld: .page, name: "setups")

        // A bundle missing its page was damaged after it was built. A force
        // unwrap would crash on launch with nothing said about why, so the window
        // says what is wrong and the user is told what to do about it.
        guard let page = Bundle.main.url(forResource: "Main", withExtension: "html"),
              let resources = Bundle.main.resourceURL else {
            NSLog("MCPSafari is missing its Main.html resource")
            self.webView.loadHTMLString(
                "<p style=\"font: -apple-system-body; padding: 2em\">MCPSafari is damaged: its window content is missing. Reinstall the app.</p>",
                baseURL: nil
            )
            return
        }
        self.bundledPageURL = page.standardizedFileURL
        self.webView.loadFileURL(page, allowingReadAccessTo: resources)

        // Enabling the extension happens in Safari, so the answer this window is
        // showing goes stale the moment the user acts on it. Re-ask whenever they
        // come back, rather than making them relaunch to see that it worked.
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(applicationDidBecomeActive),
            name: NSApplication.didBecomeActiveNotification,
            object: nil
        )
    }

    override func viewDidAppear() {
        super.viewDidAppear()
        guard !hasConfiguredWindow, let window = view.window else { return }
        hasConfiguredWindow = true
        window.minSize = NSSize(width: 480, height: 520)
        window.backgroundColor = .windowBackgroundColor
        window.titlebarAppearsTransparent = true
        window.setFrameAutosaveName("MCPSafariMainWindow")
    }

    @objc private func applicationDidBecomeActive() {
        refreshAllStatus()
    }

    func refreshAllStatus() {
        Self.updateExtensionStateDisplay(for: webView)
        webView.evaluateJavaScript("if (typeof refreshDiagnostics === 'function') refreshDiagnostics()")
    }

    func selectTab(_ index: Int) {
        guard (0...2).contains(index) else { return }
        webView.evaluateJavaScript("if (typeof selectTab === 'function') selectTab(\(index))")
    }

    func openSafariPreferences() {
        // Safari refuses this when it cannot resolve the extension, which
        // happens while a development build is registered in place of the
        // installed one. Discarding the error made the button look dead,
        // and a dead button is the one outcome that tells nobody anything.
        // The state read above already reports its own failure; this now
        // matches it rather than failing silently.
        SFSafariApplication.showPreferencesForExtension(withIdentifier: extensionBundleIdentifier) { [weak self] error in
            guard let error else { return }
            NSLog("Could not open Safari extension preferences: \(error.localizedDescription)")
            DispatchQueue.main.async {
                guard let webView = self?.webView,
                      // Escaped through JSON rather than interpolated: the
                      // message comes from Safari and lands in a script.
                      let data = try? JSONSerialization.data(withJSONObject: [error.localizedDescription]),
                      let json = String(data: data, encoding: .utf8) else { return }
                webView.evaluateJavaScript("showPreferencesError(\(json)[0])")
            }
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
    ) {
        // Keep the companion window locked to its bundled page so accidental
        // drag-drops or links can never replace the app UI.
        guard let target = navigationAction.request.url?.standardizedFileURL,
              let bundledPageURL,
              target == bundledPageURL else {
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        Self.updateExtensionStateDisplay(for: webView)
    }

    private nonisolated static func updateExtensionStateDisplay(for webView: WKWebView) {
        let completion: @Sendable (SFSafariExtensionState?, Error?) -> Void = { (state, error) in
            // No state is not the same as "not enabled". Saying "Not enabled"
            // here would send someone to Safari to tick a box that may already
            // be ticked, so the failure is reported as its own state.
            let isEnabled = error == nil ? state?.isEnabled : nil
            if let error {
                NSLog("Could not read Safari extension state: \(error.localizedDescription)")
            }

            DispatchQueue.main.async {
                webView.evaluateJavaScript("show(\(isEnabled.map(String.init) ?? "null"))")
            }
        }

        SFSafariExtensionManager.getStateOfSafariExtension(withIdentifier: extensionBundleIdentifier, completionHandler: completion)
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard SetupBridge.bundled(message), let action = message.body as? String else { return }

        switch action {
        case "open-preferences":
            openSafariPreferences()
        case "enable-native-input":
            guard let accessibilitySettingsURL else {
                NSLog("Could not form the Accessibility settings URL")
                return
            }
            NSWorkspace.shared.open(accessibilitySettingsURL)
        case "refresh-status":
            refreshAllStatus()
        case "open-docs":
            guard let documentationURL else { return }
            NSWorkspace.shared.open(documentationURL)
        default:
            break
        }
    }

}
