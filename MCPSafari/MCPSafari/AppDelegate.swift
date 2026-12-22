//
//  AppDelegate.swift
//  MCPSafari
//
//  Created by Nick Paterno on 3/23/26.
//

import Cocoa

nonisolated private let documentationURL = URL(string: "https://github.com/Epistates/MCPSafari/blob/main/docs/setup.md")

@main
class AppDelegate: NSObject, NSApplicationDelegate {

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    private var mainViewController: ViewController? {
        (NSApp.mainWindow ?? NSApp.windows.first)?.contentViewController as? ViewController
    }

    @IBAction func openSafariSettings(_ sender: Any?) {
        mainViewController?.openSafariPreferences()
    }

    @IBAction func showSetupTab(_ sender: Any?) {
        mainViewController?.selectTab(0)
    }

    @IBAction func showProfilesTab(_ sender: Any?) {
        mainViewController?.selectTab(1)
    }

    @IBAction func showSitesTab(_ sender: Any?) {
        mainViewController?.selectTab(2)
    }

    @IBAction func refreshStatus(_ sender: Any?) {
        mainViewController?.refreshAllStatus()
    }

    @IBAction func openDocumentation(_ sender: Any?) {
        guard let documentationURL else { return }
        NSWorkspace.shared.open(documentationURL)
    }

}
