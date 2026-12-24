// Copies tldts, the Public Suffix List that `clear_cookies` checks a domain
// against, into the extension at the version vendor/package.json pins.
//
//   node .github/scripts/vendor_tldts.mjs
//
// Dependabot bumps that pin, and the tests then fail until this has run on the
// branch. It fetches the release from npm, checks the tarball against the
// integrity npm publishes for it, and copies the browser build and its licence
// into Resources/vendor. vendor/tldts.json records the version and the
// SHA-256 of each copied file, so an edit to a vendored file fails the tests too.
//
// The browser build is written as ASCII. Safari doesn't read background scripts
// as UTF-8, and the build packs the list into strings it walks by character
// offset, so one rule with an accented letter shifted every lookup after it:
// `co.uk` came back as `uk`. A \u escape reads the same in any encoding.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = new URL("../../", import.meta.url);
const PIN = new URL("vendor/package.json", ROOT);
const dependency = process.argv[2] ?? "tldts";
if (!["tldts", "html2canvas-pro"].includes(dependency)) throw new Error("Unknown vendor");
const LOCK = new URL(`vendor/${dependency}.json`, ROOT);
const VENDOR = new URL("MCPSafari/MCPSafari Extension/Resources/vendor/", ROOT);

// The UMD build defines a `tldts` global when Safari loads it as a classic
// background script, and it carries its own copy of tldts-core.
const FILES = dependency === "html2canvas-pro" ? {
    "html2canvas-pro.min.js": "package/dist/html2canvas-pro.min.js",
    "html2canvas-pro.LICENSE": "package/LICENSE",
} : {
    "tldts.umd.min.js": "package/dist/index.umd.min.js",
    "tldts.LICENSE": "package/LICENSE",
};

// Every UTF-16 unit past ASCII becomes a \u escape, so a character outside the
// Basic Multilingual Plane becomes its surrogate pair, which is how a string
// holds it anyway. A backslash in front would make the escape mean something
// else, and the build has none.
function asciiOnly(source) {
    return source.replace(/[^\x00-\x7f]/g, (unit, at) => {
        if (source[at - 1] === "\\") throw new Error(`${dependency} ${version} has a backslash before a non-ASCII character at ${at}`);
        return `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`;
    });
}

async function fetchOk(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    return response;
}

const version = JSON.parse(readFileSync(PIN, "utf8")).dependencies[dependency];
if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`vendor/package.json must pin ${dependency} to an exact version, not ${version}`);
}

const release = await (await fetchOk(`https://registry.npmjs.org/${dependency}/${version}`)).json();
const integrity = release.dist.integrity;
const tarball = Buffer.from(await (await fetchOk(release.dist.tarball)).arrayBuffer());

const separator = integrity.indexOf("-");
const [algorithm, expected] = [integrity.slice(0, separator), integrity.slice(separator + 1)];
if (algorithm !== "sha512") throw new Error(`npm gave a ${algorithm} integrity for ${dependency} ${version}; expected sha512`);
const actual = createHash("sha512").update(tarball).digest("base64");
if (actual !== expected) throw new Error(`${dependency} ${version} doesn't match npm's integrity: got sha512-${actual}`);

const work = mkdtempSync(join(tmpdir(), "vendor-tldts-"));
try {
    const archive = join(work, "tldts.tgz");
    writeFileSync(archive, tarball);
    execFileSync("tar", ["-xzf", archive, "-C", work, ...Object.values(FILES)]);

    const files = {};
    for (const [name, member] of Object.entries(FILES)) {
        const destination = new URL(name, VENDOR);
        if (name.endsWith(".js")) writeFileSync(destination, asciiOnly(readFileSync(join(work, member), "utf8")));
        else copyFileSync(join(work, member), fileURLToPath(destination));
        files[name] = createHash("sha256").update(readFileSync(destination)).digest("hex");
    }
    writeFileSync(LOCK, `${JSON.stringify({ version, integrity, files }, null, 2)}\n`);
    console.log(`Vendored ${dependency} ${version}.`);
} finally {
    rmSync(work, { recursive: true, force: true });
}
