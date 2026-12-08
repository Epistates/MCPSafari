import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";

import {
    BACKGROUND_SCRIPT_FILES,
    CONTENT_SCRIPT_FILES,
    extensionSource,
    manifest,
} from "./helpers/extension-sources.mjs";

const RESOURCES = new URL("../MCPSafari/MCPSafari Extension/Resources/", import.meta.url);

// The same list of files now lives in three places: the manifest, the tests,
// and (for content scripts) the re-injection list in the background. Tests
// concatenate the files themselves, so drift between those lists cannot fail a
// behaviour test. It would ship as a file the browser never loads.
test("the manifest's background scripts are the list the tests load", () => {
    assert.deepEqual(manifest().background.scripts, BACKGROUND_SCRIPT_FILES);
});

test("the manifest's content scripts are the list the tests load", () => {
    const declared = manifest().content_scripts.find((entry) => entry.world !== "MAIN");
    assert.deepEqual(declared.js, CONTENT_SCRIPT_FILES);
});

test("the re-injection list matches the content scripts the manifest declares", () => {
    // injectContentScripts re-injects by name when a tab has lost its content
    // script. A file missing from that list leaves the tab half-loaded.
    const source = extensionSource("background-frames.js");
    const literal = /const CONTENT_SCRIPT_FILES = \[([^\]]*)\]/.exec(source);
    assert.ok(literal, "CONTENT_SCRIPT_FILES literal not found in background-frames.js");
    const listed = [...literal[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    assert.deepEqual(listed, CONTENT_SCRIPT_FILES);
});

test("every script the manifest names exists", () => {
    for (const file of [...BACKGROUND_SCRIPT_FILES, ...CONTENT_SCRIPT_FILES]) {
        assert.ok(existsSync(new URL(file, RESOURCES)), `${file} is missing`);
    }
});

// What the extension may reach is what Safari shows people when they allow it.
// A change to any of this can make Safari ask everyone again, or quietly widen
// what MCPSafari can touch, so it has to be made here on purpose and noted in
// the CHANGELOG.
test("the extension asks for the permissions it always has, and no others", () => {
    const declared = manifest();
    assert.deepEqual(declared.permissions,
        ["tabs", "activeTab", "scripting", "webNavigation", "nativeMessaging", "alarms", "storage", "cookies"]);
    assert.deepEqual(declared.host_permissions, ["<all_urls>"]);
    for (const key of ["optional_permissions", "optional_host_permissions", "externally_connectable", "web_accessible_resources"]) {
        assert.equal(declared[key], undefined, `${key} is new`);
    }
});

test("the content scripts run where and when they always have", () => {
    const placement = manifest().content_scripts.map(({ js: _, ...where }) => where);
    assert.deepEqual(placement, [
        { matches: ["<all_urls>"], all_frames: false, run_at: "document_start", world: "MAIN" },
        // An iframe with no URL of its own (about:blank, srcdoc, data:, blob:)
        // is matched by the page that made it, or a rich-text editor built in
        // one is out of reach.
        { matches: ["<all_urls>"], all_frames: true, run_at: "document_start", match_about_blank: true, match_origin_as_fallback: true },
    ]);
});

test("the background is not declared as a module", () => {
    // The background files are classic scripts that share one global: a
    // function in any of them may call a function in any other, with no
    // imports. `"type": "module"` would give each file its own scope and break
    // every cross-file reference at once, and no test here would catch it,
    // because the tests concatenate the files into a single realm.
    assert.equal(manifest().background.type, undefined);
});
