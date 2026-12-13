// Optional integration test. Resolve dependencies only from the supplied test directory.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

if (!process.argv[2]) throw new Error("Pass the widget fixture directory from docs/assertions.md");
const require = createRequire(resolve(process.argv[2], "package.json"));
const { JSDOM } = require("jsdom");
const { window } = new JSDOM('<form><div id="root"></div></form>', {
    pretendToBeVisual: true, runScripts: "outside-only",
});
for (const key of ["window", "document", "HTMLElement", "Node", "getComputedStyle",
    "MutationObserver", "requestAnimationFrame", "cancelAnimationFrame"]) globalThis[key] = window[key];

const React = require("react");
const Select = require("react-select").default;
const root = require("react-dom/client").createRoot(window.document.querySelector("#root"));
const source = readFileSync(new URL("../../MCPSafari/MCPSafari Extension/Resources/background-page.js", import.meta.url), "utf8");
const start = source.indexOf("async function reactSelectOptions(");
const end = source.indexOf("async function handleReactSelect(");
assert.ok(start >= 0 && end > start);
const invoke = window.eval("(" + source.slice(start, end) + ")");
const submissions = [];
const submitted = () => new window.FormData(window.document.querySelector("form")).get("country");
try {
    require("react-dom").flushSync(() => root.render(React.createElement(Select, {
        name: "country", inputId: "country", classNamePrefix: "country",
        options: [{ label: "Canada", value: "CA" }, { label: "Australia", value: "AU" }],
        onChange: option => submissions.push(option.value),
    })));
    const call = (selector, value = null, label = null) => invoke(selector, value, label, Date.now() + 3000);
    const list = await call("#country");
    assert.deepEqual(Array.from(list.options, option => option.value), ["CA", "AU"]);
    assert.equal(window.document.querySelector('[role="listbox"]'), null);
    assert.equal((await call(".country__control", "AU")).selected.value, "AU");
    assert.equal(submitted(), "AU");
    assert.equal((await call("#country", null, "Canada")).selected.value, "CA");
    assert.equal(submitted(), "CA");
    assert.equal((await call("#country", "CA")).changed, false);
    assert.deepEqual(submissions, ["AU", "CA"]);
    console.log("Stock React Select list, value, label, form readback and no-op checks passed.");
} finally {
    root.unmount();
    window.close();
}
